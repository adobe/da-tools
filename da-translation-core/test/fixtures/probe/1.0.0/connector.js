const attempt = async (run) => {
  try {
    return await run();
  } catch (error) {
    return `blocked: ${error.name}`;
  }
};

export default {
  async languages() {
    return { pairs: 'any' };
  },
  async status(input, host) {
    const probe = {
      fetch: await attempt(async () => (await fetch(location.href)).status),
      storage: await attempt(() => String(localStorage.getItem('x'))),
      parent: await attempt(() => window.parent.document.title),
      cookie: await attempt(() => document.cookie),
      origin: location.origin,
      sibling: await attempt(async () => Object.keys(await import(input.sibling)).length),
      unsupported: await host.message({ type: 'fetch', url: input.sibling }),
    };
    return { state: probe, items: [] };
  },
  async submit() {
    return new Promise(() => {});
  },
};
