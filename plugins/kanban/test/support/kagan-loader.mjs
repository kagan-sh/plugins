const modules = {
  "kagan/database": "./kagan-database.js",
  "kagan/threads": "./kagan-threads.js",
  "kagan/host": "./kagan-host.js",
  "kagan/process": "./kagan-process.js",
  "kagan/jobs": "./kagan-jobs.js",
  "kagan/panel": "./kagan-panel.js",
};

export async function resolve(specifier, context, next) {
  const target = modules[specifier];
  if (target) return { url: new URL(target, import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
