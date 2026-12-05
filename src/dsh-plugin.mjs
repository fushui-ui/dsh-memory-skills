/** Native function-plugin namespace; import is inert, real apply requires explicit peer SDK. */
import { DshDomainStore, createNativeDomainSpec } from './host/domain-store.mjs';
import { configuredScopeResolver, mountMemoryBridge } from './host/bridge.mjs';

export const name = 'memory-mvp';
// Confirmed b830 storage-domain apply L234 provides storageDomain after mounting ctx.storage.domain.
export const inject = ['storage', 'storageDomain', 'agents'];

export function validatePluginConfig(config) {
  if (!config || config.extractor !== 'mock' || !['auto', 'propose', 'off'].includes(config.mode)) throw new TypeError('HOST_EXPLICIT_MOCK_CONFIG_REQUIRED');
  configuredScopeResolver(config);
  if (config.maxContextBytes !== undefined && (!Number.isSafeInteger(config.maxContextBytes) || config.maxContextBytes < 512 || config.maxContextBytes > 16384)) throw new TypeError('HOST_INVALID_CONTEXT_BUDGET');
  return { ...config };
}

/** Factories allow fake-ctx tests without importing any installed module or SDK. */
export function createMemoryPlugin({ openStore, createRuntime, makeUserMessage, scopeForAgent, diagnostic } = {}) {
  if (![openStore, createRuntime, makeUserMessage].every(fn => typeof fn === 'function')) throw new TypeError('HOST_EXPLICIT_FACTORIES_REQUIRED');
  return { name, inject, async apply(ctx, rawConfig) {
    const config = validatePluginConfig(rawConfig);
    if (config.mode === 'off') return { status: 'off' };
    if (typeof ctx?.effect !== 'function') throw new TypeError('HOST_EFFECT_REQUIRED');
    const store = await openStore(ctx, config);
    let bridge;
    try {
      const runtime = await createRuntime({ store, config });
      bridge = mountMemoryBridge({ ctx, domain: runtime.domain, pipeline: runtime.pipeline, scopeForAgent: scopeForAgent ?? configuredScopeResolver(config), makeUserMessage, maxContextBytes: config.maxContextBytes ?? 4096, diagnostic });
      ctx.effect(() => async () => { await bridge.dispose(); await store.close(); });
      return { store, bridge, ...runtime };
    } catch (error) { if (bridge) await bridge.dispose(); await store.close(); throw error; }
  } };
}

/** UNVERIFIED real Loader bootstrap. No actual SDK import is executed by fake tests. */
export async function apply(ctx, rawConfig) {
  const config = validatePluginConfig(rawConfig);
  if (config.mode === 'off') return { status: 'off' };
  const [{ defineDomain, domainTable }, { z }, { createUserMessage }, { MemoryDomain }, { MemoryPipeline }, { MockExtractor }] = await Promise.all([
    import('@deepseek-ai/dsh-storage-domain'), import('zod'), import('@deepseek-ai/dsh-llm'),
    import('./memory.mjs'), import('./pipeline.mjs'), import('./mock-extractor.mjs'),
  ]);
  const plugin = createMemoryPlugin({
    async openStore(host) {
      // Fails loudly when storage-domain is not mounted; never starts a local JSON fallback.
      const facility = host.storage.domain;
      if (typeof facility?.open !== 'function') throw new TypeError('HOST_STORAGE_DOMAIN_REQUIRED');
      const handle = await facility.open(createNativeDomainSpec({ defineDomain, domainTable, z }));
      try { return await DshDomainStore.open({ domain: handle }); }
      catch (error) { await handle.close(); throw error; }
    },
    async createRuntime({ store }) {
      const domain = new MemoryDomain({ store, mode: config.mode });
      const pipeline = new MemoryPipeline({ store, domain, extractor: new MockExtractor(), maxCalls: config.maxCalls ?? 100, maxInputBytes: config.maxInputBytes ?? 65536, maxAttempts: config.maxAttempts ?? 2 });
      return { domain, pipeline };
    },
    makeUserMessage: createUserMessage,
  });
  return plugin.apply(ctx, config);
}
