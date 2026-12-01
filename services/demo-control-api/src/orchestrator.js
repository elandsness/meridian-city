'use strict'

const axios = require('axios');
const fs = require('fs');

class FailureOrchestrator {
  constructor(config, industryConfig) {
    this.config = config;
    this.industryConfig = industryConfig;
    this.activeFailures = new Map(); // failureId -> { startTime, params, steps: [] }
    this.targetServices = {
      'ai-service': config.AI_SERVICE_URL,
      'analytics-service': config.ANALYTICS_SERVICE_URL,
      'iot-simulator': config.IOT_SIMULATOR_URL,
      'identity-service': config.IDENTITY_SERVICE_URL,
      'workflow-service': config.WORKFLOW_SERVICE_URL,
      'transaction-service': config.TRANSACTION_SERVICE_URL,
      'routing-service': config.ROUTING_SERVICE_URL,
      'notification-service': config.NOTIFICATION_SERVICE_URL,
      'traffic-bot': config.TRAFFIC_BOT_URL,
      'news-ticker-service': config.NEWS_TICKER_SERVICE_URL,
      'weather-service': config.WEATHER_SERVICE_URL,
      'customer-entity-service': config.CUSTOMER_ENTITY_SERVICE_URL,
      'ops-entity-service': config.OPS_ENTITY_SERVICE_URL,
      'journey-service': config.JOURNEY_SERVICE_URL,
    };
  }

  async startFailure(failureId, params = {}) {
    const failureDef = this.industryConfig.failures?.[failureId];
    if (!failureDef) throw new Error(`Failure ${failureId} not found in catalog`);

    // Conflict detection: check if any active failure targets the same target+type+match
    for (const [id, active] of this.activeFailures) {
      for (const step of failureDef.steps) {
        for (const activeStep of this.activeFailures.get(id).steps) {
          if (step.target === activeStep.target && step.type === activeStep.type && JSON.stringify(step.match) === JSON.stringify(activeStep.match)) {
            throw new Error(`Conflict: failure ${id} already has an active fault on ${step.target}:${step.type}`);
          }
        }
      }
    }

    this.activeFailures.set(failureId, {
      startTime: Date.now(),
      params,
      steps: failureDef.steps
    });
  }

  async stopFailure(failureId) {
    this.activeFailures.delete(failureId);
  }

  async reconcile() {
    const targetSets = new Map(); // target -> { lease_seconds, faults: [] }

    for (const [id, active] of this.activeFailures) {
      const failureDef = this.industryConfig.failures?.[id];
      if (!failureDef) continue;

      const elapsed = (Date.now() - active.startTime) / 1000;

      for (const step of failureDef.steps) {
        if (step.at && elapsed < step.at) continue;

        const target = step.target;
        if (!this.targetServices[target]) continue;

        if (!targetSets.has(target)) {
          targetSets.set(target, { lease_seconds: 60, faults: [] });
        }

        targetSets.get(target).faults.push({
          id: `${id}:${step.type}:${step.match ? JSON.stringify(step.match) : 'all'}`,
          failure_id: id,
          type: step.type,
          rate: step.rate ?? 1.0,
          match: step.match,
          params: { ...step.params, ...active.params }
        });
      }
    }

    // Push updates to targets
    for (const [target, payload] of targetSets) {
      try {
        const url = `${this.targetServices[target]}/admin/faults`;
        await axios.put(url, payload);
      } catch (e) {
        console.error(`Failed to push faults to ${target}: ${e.message}`);
      }
    }

    // Also clear services that no longer have faults
    for (const target of Object.keys(this.targetServices)) {
      if (!targetSets.has(target)) {
        try {
          await axios.delete(`${this.targetServices[target]}/admin/faults`);
        } catch (e) {
          // Ignore errors when clearing empty sets
        }
      }
    }
  }
}

module.exports = FailureOrchestrator;
