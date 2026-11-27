// ../../packages/sdk/src/errors.js
var CONNECTOR_ERROR_CODES = Object.freeze([
  "auth-failed",
  "rate-limited",
  "unsupported-language",
  "invalid-content",
  "vendor-error",
  "not-found"
]);
var HOST_ERROR_CODES = Object.freeze([
  "timeout",
  "payload-too-large",
  "vendor-sign-in-required",
  "unsupported-message"
]);
var ERROR_CODES = Object.freeze([...CONNECTOR_ERROR_CODES, ...HOST_ERROR_CODES]);
function connectorError(code, message, { retryAfter } = {}) {
  if (!CONNECTOR_ERROR_CODES.includes(code)) {
    throw new TypeError(`unknown connector error code: ${code}`);
  }
  const error = { code, message };
  if (retryAfter !== void 0) {
    error.retryAfter = retryAfter;
  }
  return { error };
}

// src/connector.js
var API = "https://api.sample.example.com/v1";
var STATUSES = {
  new: "queued",
  translating: "in-progress",
  done: "ready",
  error: "failed",
  cancelled: "cancelled"
};
async function call(host, method, path, body) {
  const res = await host.message({
    type: "egress",
    method,
    url: `${API}${path}`,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : void 0
  });
  if (res.error) {
    return res;
  }
  if (res.status === 401 || res.status === 403) {
    return connectorError("auth-failed", "the vendor rejected the API key");
  }
  if (res.status === 429) {
    return connectorError("rate-limited", "too many requests", {
      retryAfter: Number(res.headers["retry-after"] ?? 60)
    });
  }
  if (res.status === 404) {
    return connectorError("not-found", `${method} ${path} was not found`);
  }
  if (res.status === 400 || res.status === 422) {
    return connectorError("invalid-content", res.body);
  }
  if (res.status >= 400) {
    return connectorError("vendor-error", `vendor returned ${res.status}`);
  }
  return { data: res.body ? JSON.parse(res.body) : {} };
}
async function languages({ options }, host) {
  const res = await call(host, "GET", `/projects/${options.project}/languages`);
  if (res.error) {
    return res;
  }
  return { pairs: res.data.pairs.map(({ from, to }) => ({ source: from, targets: to })) };
}
async function submit({
  options,
  title,
  items,
  targets,
  dueDate,
  submissionKey
}, host) {
  const res = await call(host, "POST", `/projects/${options.project}/jobs`, {
    name: submissionKey,
    title,
    due: dueDate,
    targets,
    documents: items.map(({
      id,
      html,
      path,
      sourceLang
    }) => ({
      id,
      html,
      path,
      source: sourceLang
    }))
  });
  if (res.error) {
    return res;
  }
  return { state: { jobId: res.data.id }, jobs: [{ id: res.data.id, targets }] };
}
async function reconcile({ options, submissionKey }, host) {
  const res = await call(host, "GET", `/projects/${options.project}/jobs?name=${encodeURIComponent(submissionKey)}`);
  if (res.error) {
    return res;
  }
  const [job] = res.data.jobs;
  return job ? { state: { jobId: job.id } } : { notFound: true };
}
async function status({ options, state }, host) {
  const res = await call(host, "GET", `/projects/${options.project}/jobs/${state.jobId}`);
  if (res.error) {
    return res;
  }
  return {
    state,
    items: res.data.documents.map(({ id, lang, state: s }) => ({
      id,
      lang,
      status: STATUSES[s] ?? "in-progress"
    })),
    progress: res.data.progress === void 0 ? void 0 : res.data.progress / 100
  };
}
async function fetch({
  options,
  state,
  lang,
  ids
}, host) {
  const query = ids.map(encodeURIComponent).join(",");
  const res = await call(host, "GET", `/projects/${options.project}/jobs/${state.jobId}/translations/${lang}?ids=${query}`);
  if (res.error) {
    return res;
  }
  return { state, items: res.data.documents.map(({ id, html }) => ({ id, lang, html })) };
}
async function cancel({ options, state, lang }, host) {
  const suffix = lang ? `?lang=${lang}` : "";
  const res = await call(host, "POST", `/projects/${options.project}/jobs/${state.jobId}/cancel${suffix}`);
  if (res.error) {
    return res;
  }
  return { state };
}
var connector_default = {
  languages,
  submit,
  reconcile,
  status,
  fetch,
  cancel
};
export {
  connector_default as default
};
