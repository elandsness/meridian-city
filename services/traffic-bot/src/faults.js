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

async function faultMiddleware(req, res, next) {
  const path = req.url;
  if (path.startsWith('/admin') || path.startsWith('/health')) {
    return next();
  }

  if (!faultAgent.isLeaseActive()) {
    return next();
  }

  for (const fault of faultAgent.activeFaults.values()) {
    if (Math.random() >= fault.rate) continue;

    const match = fault.match || {};
    if (match.route && !matchPath(match.route, path)) continue;
    if (match.method && match.method.toUpperCase() !== req.method.toUpperCase()) continue;

    if (fault.type === 'latency') {
      const params = fault.params || {};
      const delay = (params.delay_ms || 0) + (Math.random() * 2 - 1) * (params.jitter_ms || 0);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, delay)));
    } else if (fault.type === 'http_error') {
      res.status(500).json({ error: 'Fault Injection: HTTP Error' });
      return; 
    } else if (fault.type === 'exception') {
      return next(new Error('Fault Injection: Exception'));
    }
  }
  next();
}

function faultRoutes(app, serviceName) {
  app.get('/admin/faults', (req, res) => {
    res.json({
      service: serviceName,
      capabilities: faultAgent.getCapabilities(),
      lease_expires_at: new Date(faultAgent.leaseExpiresAt).toISOString(),
      faults: Array.from(faultAgent.activeFaults.values()),
    });
  });

  app.put('/admin/faults', (req, res) => {
    const { lease_seconds, faults } = req.body;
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
    res.json({ applied, rejected });
  });

  app.delete('/admin/faults', (req, res) => {
    faultAgent.clearFaults();
    res.status(204).send();
  });
}

module.exports = { faultAgent, faultMiddleware, faultRoutes };
