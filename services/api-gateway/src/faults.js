'use strict'

const faultAgent = {
  activeFaults: new Map(),
  leaseExpiresAt: 0,

  updateFaults(leaseSeconds, faults) {
    this.leaseExpiresAt = Date.now() + (leaseSeconds * 1000);
    this.activeFaults.clear();
    faults.forEach(f => this.activeFaults.set(f.id, f));
  },

  clearFaults() {
    this.activeFaults.clear();
    this.leaseExpiresAt = 0;
  },

  isLeaseActive() {
    return Date.now() < this.leaseExpiresAt;
  },

  getCapabilities() {
    return ['latency', 'http_error', 'exception'];
  }
}

function matchPath(pattern, path) {
  const regex = new RegExp('^' + pattern.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
  return regex.test(path);
}

async function faultHook(request, reply) {
  const path = request.url;
  if (path.startsWith('/admin') || path.startsWith('/health')) {
    return;
  }

  if (!faultAgent.isLeaseActive()) {
    return;
  }

  for (const fault of faultAgent.activeFaults.values()) {
    if (Math.random() >= fault.rate) continue;

    const match = fault.match || {};
    if (match.route && !matchPath(match.route, path)) continue;
    if (match.method && match.method.toUpperCase() !== request.method.toUpperCase()) continue;

    if (fault.type === 'latency') {
      const params = fault.params || {};
      const delay = (params.delay_ms || 0) + (Math.random() * 2 - 1) * (params.jitter_ms || 0);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, delay)));
    } else if (fault.type === 'http_error') {
      reply.code(500).send({ error: 'Fault Injection: HTTP Error' });
      return; 
    } else if (fault.type === 'exception') {
      throw new Error('Fault Injection: Exception');
    }
  }
}

async function faultRoutes(fastify, options) {
  fastify.get('/admin/faults', async (request, reply) => {
    return {
      service: options.serviceName,
      capabilities: faultAgent.getCapabilities(),
      lease_expires_at: new Date(faultAgent.leaseExpiresAt).toISOString(),
      faults: Array.from(faultAgent.activeFaults.values()),
    };
  });

  fastify.put('/admin/faults', async (request, reply) => {
    const { lease_seconds, faults } = request.body;
    const applied = [];
    const rejected = [];

    for (const f of faults) {
      if (!faultAgent.getCapabilities().includes(f.type)) {
        rejected.push({ id: f.id, reason: `Unsupported type: ${f.type}` });
        continue;
      }
      applied.push(f.id);
    }

    faultAgent.updateFaults(lease_seconds, faults);
    return { applied, rejected };
  });

  fastify.delete('/admin/faults', async (request, reply) => {
    faultAgent.clearFaults();
    reply.code(204).send();
  });
}

module.exports = { faultAgent, faultHook, faultRoutes };
