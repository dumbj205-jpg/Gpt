import { PanelError, redact, runProcess } from './common.mjs';

const endpoint = 'https://backboard.railway.com/graphql/v2';
const railwayId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export class Railway {
  constructor(token, { panelProject, panelService, cli = 'railway' } = {}) {
    this.token = token?.trim();
    this.panelProject = panelProject?.toLowerCase();
    this.panelService = panelService?.toLowerCase();
    this.cli = cli;
    this.cache = new Map();
  }

  get configured() {
    return Boolean(this.token);
  }

  async query(query, variables = {}) {
    if (!this.token) throw new PanelError(503, 'Set PANEL_RAILWAY_TOKEN on the panel service to connect Railway.');
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Project-Access-Token': this.token },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(18_000),
        redirect: 'error',
      });
    } catch {
      throw new PanelError(502, 'Could not reach Railway. Try again in a moment.');
    }
    if (response.status === 429) throw new PanelError(429, 'Railway is rate limiting requests. Try again shortly.');
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body?.errors?.length || !body?.data) {
      const reason = String(body?.errors?.[0]?.message ?? '');
      if (response.status === 401 || response.status === 403 || /not authorized|unauthorized|forbidden/i.test(reason)) {
        throw new PanelError(403, 'Railway denied this action. Verify the project token and linked service.');
      }
      // GraphQL diagnostics can echo arguments, including variable values.
      throw new PanelError(502, 'Railway could not complete this request. Check the linked service in Railway.');
    }
    return body.data;
  }

  cached(key, duration, read) {
    const old = this.cache.get(key);
    if (old && Date.now() - old.time < duration) return old.value;
    const value = Promise.resolve().then(read);
    this.cache.set(key, { time: Date.now(), value });
    value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); });
    if (this.cache.size > 500) {
      for (const [entry, state] of this.cache) {
        if (Date.now() - state.time > 60_000) this.cache.delete(entry);
      }
    }
    return value;
  }

  invalidate(serviceId) {
    for (const key of this.cache.keys()) if (key.includes(serviceId)) this.cache.delete(key);
  }

  scope() {
    return this.cached('scope', 600_000, async () => {
      const { projectToken: scope } = await this.query('query { projectToken { projectId environmentId } }');
      if (!railwayId.test(scope?.projectId) || !railwayId.test(scope?.environmentId)) {
        throw new PanelError(403, 'Use a Railway Project Token for the bot environment.');
      }
      if (scope.projectId.toLowerCase() === this.panelProject && !railwayId.test(this.panelService)) {
        throw new PanelError(503, 'Railway must provide the panel service ID to manage bots in this project.');
      }
      return scope;
    });
  }

  target(serviceId) {
    if (typeof serviceId !== 'string' || !railwayId.test(serviceId)) {
      throw new PanelError(400, 'Enter a valid Railway Service ID.');
    }
    if (serviceId.toLowerCase() === this.panelService) {
      throw new PanelError(400, 'Link a separate bot service in Railway.');
    }
    return this.scope();
  }

  async services() {
    const { projectId } = await this.scope();
    return this.cached('services', 15_000, async () => {
      const { project } = await this.query(
        'query Services($id: String!) { project(id: $id) { services { edges { node { id name } } } } }',
        { id: projectId });
      return project.services.edges.map(edge => edge.node)
        .filter(service => service.id.toLowerCase() !== this.panelService);
    });
  }

  async service(serviceId) {
    const { environmentId } = await this.target(serviceId);
    return this.cached('service:' + serviceId, 5_000, async () => {
      const { serviceInstance } = await this.query(
        `query Service($serviceId: String!, $environmentId: String!) {
          serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
            serviceName numReplicas region latestDeployment { id status createdAt }
          }
        }`, { serviceId, environmentId });
      if (!serviceInstance) throw new PanelError(404, 'That Railway service is unavailable in the linked environment.');
      return serviceInstance;
    });
  }

  async deployments(serviceId, fresh = false) {
    const scope = await this.target(serviceId);
    const read = async () => {
      const { deployments } = await this.query(
        `query Deployments($input: DeploymentListInput!, $first: Int) {
          deployments(input: $input, first: $first) {
            edges { node { id status createdAt meta deploymentStopped canRedeploy } }
          }
        }`, { input: { ...scope, serviceId }, first: 16 });
      return deployments.edges.map(({ node }) => node.deploymentStopped
        ? { ...node, status: 'STOPPED' }
        : node);
    };
    return fresh ? read() : this.cached('deployments:' + serviceId, 6_000, read);
  }

  async logs(serviceId, deploymentId, type) {
    await this.target(serviceId);
    const field = type === 'build' ? 'buildLogs' : 'deploymentLogs';
    return this.cached('logs:' + serviceId + ':' + deploymentId + ':' + field, 4_000, async () => {
      const data = await this.query(
        `query Logs($deploymentId: String!, $limit: Int) {
          ${field}(deploymentId: $deploymentId, limit: $limit) { timestamp message severity }
        }`, { deploymentId, limit: 250 });
      return data[field].map(item => ({
        timestamp: item.timestamp, severity: item.severity,
        message: redact(item.message, [this.token]).slice(0, 4000),
      })).sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
    });
  }

  async putVariables(serviceId, variables) {
    const scope = await this.target(serviceId);
    const { variableCollectionUpsert } = await this.query(
      `mutation PutVariables($input: VariableCollectionUpsertInput!) {
        variableCollectionUpsert(input: $input)
      }`, { input: { ...scope, serviceId, variables, skipDeploys: true, replace: false } });
    if (variableCollectionUpsert === false) throw new PanelError(502, 'Railway did not save the variables.');
    this.invalidate(serviceId);
  }

  async variableNames(serviceId) {
    const scope = await this.target(serviceId);
    const { variables } = await this.query(
      `query VariableNames($projectId: String!, $environmentId: String!, $serviceId: String!) {
        variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
      }`, { ...scope, serviceId });
    return Object.keys(variables ?? {});
  }

  async action(serviceId, deploymentId, action) {
    await this.target(serviceId);
    const operations = {
      stop: ['deploymentStop', ''], cancel: ['deploymentCancel', ''],
      restart: ['deploymentRestart', ''], start: ['deploymentRedeploy', ' { id status }'],
    };
    if (!Object.hasOwn(operations, action) || !railwayId.test(deploymentId)) {
      throw new PanelError(400, 'Choose a valid Railway deployment action.');
    }
    const [mutation, selection] = operations[action];
    const result = await this.query(
      `mutation Power($id: String!) { ${mutation}(id: $id)${selection} }`, { id: deploymentId });
    this.invalidate(serviceId);
    if (result[mutation] === false) throw new PanelError(502, 'Railway did not accept this action.');
    return result[mutation];
  }

  cliEnv() {
    // Do not forward panel secrets, inherited CLI configuration, or panel service IDs.
    return {
      PATH: process.env.PATH,
      RAILWAY_TOKEN: this.token,
      CI: 'true',
      NO_COLOR: '1',
      RAILWAY_TELEMETRY_DISABLED: '1',
      ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    };
  }

  async upload(serviceId, releaseRoot, releaseId) {
    const { projectId, environmentId } = await this.target(serviceId);
    const message = 'Bot Panel ' + releaseId;
    const args = ['up', releaseRoot, '--path-as-root', '--detach', '--json', '--no-gitignore',
      '--project', projectId, '--environment', environmentId, '--service', serviceId,
      '--message', message];
    const result = await runProcess(this.cli, args, {
      cwd: releaseRoot, env: this.cliEnv(), timeout: 300_000,
    }).catch(error => {
      throw new PanelError(503, error.code === 'ENOENT'
        ? 'The Railway CLI is missing. Deploy the panel with its Dockerfile.'
        : 'Could not start the Railway CLI.');
    });
    const output = redact(result.stdout + '\n' + result.stderr, [this.token]);
    this.invalidate(serviceId);
    if (result.code !== 0) {
      const note = output.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 650);
      throw new PanelError(502, (result.signal ? 'Railway upload timed out. Check Railway before trying again.' :
        'Railway did not accept the deployment.') + (note ? ' ' + note : ''));
    }
    for (const line of result.stdout.trim().split('\n').reverse()) {
      let receipt;
      try { receipt = JSON.parse(line); }
      catch { continue; }
      if (typeof receipt?.deploymentId === 'string' && railwayId.test(receipt.deploymentId)) {
        return receipt.deploymentId;
      }
    }
    return null;
  }

  async volumesFor(serviceId) {
    const { projectId, environmentId } = await this.target(serviceId);
    return this.cached('volumes:' + serviceId, 18_000, async () => {
      const { project } = await this.query(
        `query Volumes($id: String!) {
          project(id: $id) {
            volumes { edges { node {
              name volumeInstances { edges { node { id serviceId environmentId mountPath } } }
            } } }
          }
        }`, { id: projectId });
      return project.volumes.edges.flatMap(({ node }) =>
        node.volumeInstances.edges.map(edge => ({ ...edge.node, name: node.name })))
        .filter(volume => volume.serviceId === serviceId && volume.environmentId === environmentId);
    });
  }

  async backups(volumeInstanceId) {
    const { volumeInstanceBackupList } = await this.query(
      `query Backups($volumeInstanceId: String!) {
        volumeInstanceBackupList(volumeInstanceId: $volumeInstanceId) { id name createdAt expiresAt usedMB }
      }`, { volumeInstanceId });
    return volumeInstanceBackupList ?? [];
  }

  async backup(volumeInstanceId) {
    return this.query(
      `mutation Backup($volumeInstanceId: String!) {
        volumeInstanceBackupCreate(volumeInstanceId: $volumeInstanceId) { workflowId }
      }`, { volumeInstanceId });
  }

  async metrics(serviceId) {
    const { projectId, environmentId } = await this.target(serviceId);
    return this.cached('metrics:' + serviceId, 45_000, async () => {
      const result = await runProcess(this.cli, [
        'metrics', '--project', projectId, '--service', serviceId, '--environment', environmentId,
        '--since', '1h', '--cpu', '--memory', '--network', '--volume', '--json',
      ], { env: this.cliEnv(), timeout: 18_000 }).catch(() => null);
      if (result?.code !== 0) throw new PanelError(502, 'Railway metrics are unavailable here. Open the service in Railway to check usage.');
      try { return JSON.parse(result.stdout); }
      catch { throw new PanelError(502, 'Railway did not return readable metrics.'); }
    });
  }
}
