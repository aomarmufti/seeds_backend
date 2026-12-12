// lib/assistant/client.js — the one place the Anthropic client is built,
// so tests can replace it without a network.
let client = null;

function isConfigured() {
  return !!process.env.ANTHROPIC_API_KEY;
}

function getClient() {
  if (!client) {
    const Anthropic = require('@anthropic-ai/sdk');
    client = new Anthropic({ timeout: 45000, maxRetries: 1 });
  }
  return client;
}

module.exports = { getClient, isConfigured };
