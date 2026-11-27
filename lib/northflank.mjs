import { PanelError, redact } from './common.mjs';

const endpoint = 'https://api.northflank.com/v1';
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{1,62}$/;

export class Northflank {
  constructor(token, projectId, stageId = '') {
    this.token = token;
    this.projectId = projectId;
    this.stageId = stageId;
    this.cache = new Map();
  }

  get configured() { return Boolean(this.token && this.projectId); }

  async request(path, { method = 'GET', body, query = '' } = {}) {
    if (!this.configured) throw new PanelError(503, 'Set PANEL_NORTHFLANK_TOKEN and PANEL_NORTHFLANK_PROJECT_ID to connect Northflank.');
    let response;
    try {
      response = await fetch(endpoint + path + (query ? '?' + query : ''), {
        method,
        headers: { Authorization: 'Bearer ' + this.token, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(25_000), redirect: 'error',
      });
    } catch {
      throw new PanelError(502, 'Could not reach Northflank. Try again in a moment.');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new PanelError(403, 'Northflank denied the request. Check the API token permissions and project ID.');
      if (response.status === 404) throw new PanelError(404, 'That Northflank resource was not found in the configured project.');
      if (response.status === 429) throw new PanelError(429, 'Northflank is rate limiting requests. Try again shortly.');
      throw new PanelError(502, 'Northflank could not complete the request. Check the project, service configuration, and API permissions.');
    }
    return data.data ?? data;
  }

  scope() { return Promise.resolve({ projectId: this.projectId, environmentId: this.stageId || '' }); }

  async services() {
    const result = await this.request(`/projects/${encodeURIComponent(this.projectId)}/services`, { query: 'per_page=100&page=1' });
    return (result.services ?? []).filter(service => !service.serviceType || service.serviceType === 'combined')
      .map(({ id, name, serviceType }) => ({ id, name, serviceType }));
  }

  async service(serviceId) {
    if (!idPattern.test(serviceId)) throw new PanelError(400, 'Enter a valid Northflank service ID.');
    const service = await this.request(`/projects/${encodeURIComponent(this.projectId)}/services/${encodeURIComponent(serviceId)}`);
    if (this.stageId && service.stageId && service.stageId !== this.stageId) throw new PanelError(400, 'That service belongs to a different Northflank stage.');
    if (service.serviceType && service.serviceType !== 'combined') throw new PanelError(400, 'Link a Northflank combined service so it can build and run your bot.');
    return service;
  }

  async deployments(serviceId) {
    const [deploymentResult, buildResult] = await Promise.all([
      this.request(`/projects/${this.projectId}/services/${serviceId}/deployments`, { query: 'per_page=20&page=1' }),
      this.request(`/projects/${this.projectId}/services/${serviceId}/build`, { query: 'per_page=20&page=1' }),
    ]);
    const deployments = (deploymentResult.deployments ?? []).map(row => ({
      id: row.id, createdAt: row.createdAt, status: row.active ? 'SUCCESS' : 'REMOVED',
      active: Boolean(row.active), kind: 'deployment', name: row.name,
    }));
    const builds = (buildResult.builds ?? []).map(row => ({
      id: row.id, createdAt: row.createdAt, status: ({ SUCCESS: 'BUILD_SUCCESS', FAILURE: 'BUILD_FAILED', SUBMISSION_FAILURE: 'BUILD_FAILED' })[row.status] || row.status || 'UNKNOWN',
      active: false, kind: 'build', name: row.message || 'Build',
    }));
    return [...deployments, ...builds].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  async upload(serviceId, _releaseRoot, _releaseId, bundleUrl) {
    if (!bundleUrl || !/^https:\/\//i.test(bundleUrl)) throw new PanelError(503, 'Set PANEL_PUBLIC_URL to the public HTTPS URL of this panel before deploying bots.');
    const result = await this.request(`/projects/${this.projectId}/services/${serviceId}/build`, { method: 'POST', body: { bundleUrl } });
    return result.id ?? null;
  }

  async action(serviceId, deploymentId, action) {
    if (action === 'cancel') {
      await this.request(`/projects/${this.projectId}/services/${serviceId}/build/${deploymentId}`, { method: 'DELETE' });
      return { id: deploymentId, status: 'ABORTED' };
    }
    const endpointByAction = { restart: 'restart', stop: 'pause', start: 'resume' };
    const endpointAction = endpointByAction[action];
    if (!endpointAction) throw new PanelError(400, 'Unknown Northflank service action.');
    await this.request(`/projects/${this.projectId}/services/${serviceId}/${endpointAction}`, { method: 'POST', body: {} });
    return { id: deploymentId, status: action === 'stop' ? 'REMOVED' : 'IN_PROGRESS' };
  }

  async logs(serviceId, deploymentId, type) {
    const params = new URLSearchParams({ lineLimit: '250', direction: 'backward' });
    let path;
    if (type === 'build') {
      if (deploymentId) params.set('buildId', deploymentId);
      path = `/projects/${this.projectId}/services/${serviceId}/build-logs`;
    } else {
      params.set('type', 'runtime');
      if (deploymentId) params.set('deploymentId', deploymentId);
      path = `/projects/${this.projectId}/services/${serviceId}/logs`;
    }
    const result = await this.request(path, { query: params.toString() });
    return (Array.isArray(result) ? result : result.logs ?? []).map(item => ({
      timestamp: item.ts, severity: 'info', message: redact(String(item.log ?? ''), [this.token]).slice(0, 4000),
    })).reverse();
  }

  async variables(serviceId) {
    const service = await this.service(serviceId);
    return service.runtimeEnvironment ?? {};
  }

  async putVariables(serviceId, variables) {
    const current = await this.variables(serviceId);
    await this.request(`/projects/${this.projectId}/services/combined/${serviceId}`, {
      method: 'PATCH', body: { runtimeEnvironment: { ...current, ...variables } },
    });
  }

  async variableNames(serviceId) { return Object.keys(await this.variables(serviceId)); }

  async metrics(serviceId) {
    const params = new URLSearchParams({ queryType: 'range', duration: '3600' });
    for (const metric of ['cpu', 'memory', 'diskUsage', 'networkIngress', 'networkEgress']) params.append('metricTypes', metric);
    return this.request(`/projects/${this.projectId}/services/${serviceId}/metrics`, { query: params.toString() });
  }

  async volumesFor() { return []; }
  async backups() { return []; }
  async backup() { throw new PanelError(409, 'Northflank volume backups are managed separately in the Northflank dashboard.'); }
}
