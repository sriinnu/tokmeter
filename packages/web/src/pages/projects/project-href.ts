/**
 * Route for one project. Names can be paths, so the whole name is a single
 * encoded segment — the shape dashboard-server.mjs allows (`/projects/[^/]+`).
 * Dots are percent-encoded (`%2E`) so `"."` and `".."` project names are not
 * collapsed by URL path normalization.
 */
export function projectHref(project: string): string {
  return `/projects/${encodeURIComponent(project).replace(/\./g, "%2E")}`;
}
