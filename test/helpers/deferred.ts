export function deferred() {
  return Promise.withResolvers<void>();
}
