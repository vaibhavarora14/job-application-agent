const JSON_LD_ESCAPES = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

/**
 * Harden JSON-LD serialization for inline script elements.
 * @param {unknown} data
 * @returns {string}
 */
export function serializeJsonLd(data) {
  const json = JSON.stringify(data);
  if (json === undefined) return 'null';
  return json.replace(/[<>&\u2028\u2029]/g, (char) => JSON_LD_ESCAPES[char]);
}
