export function errno(code: string, message = code) {
  return Object.assign(new Error(message), { code });
}
