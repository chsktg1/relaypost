export class TemplateRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateRenderError";
  }
}

/**
 * Render a `{{variable}}` template. Strict on purpose: a missing variable is
 * an error, never a silently blank notification.
 */
export function renderTemplate(
  template: string,
  variables: Record<string, string | number>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, name: string) => {
    if (!(name in variables)) {
      throw new TemplateRenderError(`missing template variable: ${name}`);
    }
    return String(variables[name]);
  });
}
