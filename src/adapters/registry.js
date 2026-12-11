'use strict';

function createAdapterRegistry(initialAdapters = []) {
  const adapters = new Map();

  function register(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
      throw new Error('Adapter must define a non-empty string id');
    }
    adapters.set(adapter.id, adapter);
    return adapter;
  }

  function get(id) {
    return adapters.get(id) || null;
  }

  function requireAdapter(id) {
    const adapter = adapters.get(id);
    if (!adapter) {
      throw new Error(`Unknown agent adapter: ${id}`);
    }
    return adapter;
  }

  function has(id) {
    return adapters.has(id);
  }

  function list() {
    return Array.from(adapters.values());
  }

  for (const adapter of initialAdapters) {
    register(adapter);
  }

  return {
    register,
    get,
    require: requireAdapter,
    has,
    list,
  };
}

module.exports = {
  createAdapterRegistry,
};
