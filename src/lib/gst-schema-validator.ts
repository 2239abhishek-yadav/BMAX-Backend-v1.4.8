export interface GstSchemaIssue { path: string; message: string; }

/**
 * Small dependency-free JSON Schema validator for the structural keywords used
 * by GST portal return schemas. It intentionally fails closed on unsupported
 * schema constructs instead of claiming a payload is valid.
 */
export function validateGstPortalJson(schema: any, payload: any): { valid: boolean; issues: GstSchemaIssue[] } {
  const issues: GstSchemaIssue[] = [];
  const walk = (rule: any, value: any, path: string) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      issues.push({ path, message: 'Invalid schema node' }); return;
    }
    const supported = new Set(['type','required','properties','additionalProperties','items','enum','const','minimum','maximum','minLength','maxLength','pattern','minItems','maxItems']);
    for (const key of Object.keys(rule)) if (!supported.has(key)) issues.push({ path, message: `Unsupported schema keyword: ${key}` });
    const type = rule.type;
    const matches = (t: string) => t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : t === 'array' ? Array.isArray(value) : t === 'string' ? typeof value === 'string'
      : t === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : t === 'integer' ? Number.isInteger(value) : t === 'boolean' ? typeof value === 'boolean'
      : t === 'null' ? value === null : true;
    if (type && !(Array.isArray(type) ? type.some(matches) : matches(type))) {
      issues.push({ path, message: `Expected ${Array.isArray(type) ? type.join('|') : type}` }); return;
    }
    if (Object.prototype.hasOwnProperty.call(rule, 'const') && value !== rule.const) issues.push({ path, message: 'Value does not match const' });
    if (Array.isArray(rule.enum) && !rule.enum.some((v: any) => JSON.stringify(v) === JSON.stringify(value))) issues.push({ path, message: 'Value is not in enum' });
    if (typeof value === 'string') {
      if (rule.minLength !== undefined && value.length < rule.minLength) issues.push({ path, message: `Minimum length is ${rule.minLength}` });
      if (rule.maxLength !== undefined && value.length > rule.maxLength) issues.push({ path, message: `Maximum length is ${rule.maxLength}` });
      if (rule.pattern && !(new RegExp(rule.pattern).test(value))) issues.push({ path, message: `Value does not match pattern ${rule.pattern}` });
    }
    if (typeof value === 'number') {
      if (rule.minimum !== undefined && value < rule.minimum) issues.push({ path, message: `Minimum is ${rule.minimum}` });
      if (rule.maximum !== undefined && value > rule.maximum) issues.push({ path, message: `Maximum is ${rule.maximum}` });
    }
    if (Array.isArray(value)) {
      if (rule.minItems !== undefined && value.length < rule.minItems) issues.push({ path, message: `Minimum items is ${rule.minItems}` });
      if (rule.maxItems !== undefined && value.length > rule.maxItems) issues.push({ path, message: `Maximum items is ${rule.maxItems}` });
      if (rule.items) value.forEach((item, i) => walk(rule.items, item, `${path}[${i}]`));
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const required of rule.required || []) if (!Object.prototype.hasOwnProperty.call(value, required)) issues.push({ path: `${path}.${required}`, message: 'Required property missing' });
      for (const [key, child] of Object.entries(value)) {
        if (rule.properties && Object.prototype.hasOwnProperty.call(rule.properties, key)) walk(rule.properties[key], child, `${path}.${key}`);
        else if (rule.additionalProperties === false) issues.push({ path: `${path}.${key}`, message: 'Additional property is not allowed' });
        else if (rule.additionalProperties && typeof rule.additionalProperties === 'object') walk(rule.additionalProperties, child, `${path}.${key}`);
      }
    }
  };
  walk(schema, payload, '$');
  return { valid: issues.length === 0, issues: issues.slice(0, 500) };
}
