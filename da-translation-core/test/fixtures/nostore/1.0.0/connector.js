window.parent.postMessage({ type: 'nostore-ran' }, '*');

export default {
  async languages() {
    return { pairs: 'any' };
  },
};
