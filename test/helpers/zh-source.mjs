// Existing source contracts check the Chinese UI at specific JSX / metadata sites.
// Inline only static dictionary references, retaining actual bindings in templates.
// Never evaluate a component, expression or user-supplied value while reading source.
import zh from '../../frontend/src/lib/i18n/zh.js'

export function zhSource(source) {
  const literal = key => {
    if (!Object.hasOwn(zh, key)) throw new Error('Missing zh key ' + key)
    return zh[key]
  }
  return source
    .replace(/get (\w+)\(\) \{ return translate\('([\w.]+)'\) \}/g,
      (_, name, key) => name + ": '" + literal(key) + "'")
    .replace(/=\{translate\('([\w.]+)'\)\}/g, (_, key) => '=' + JSON.stringify(literal(key)))
    .replace(/\{translate\('([\w.]+)'\)\}/g, (_, key) => literal(key))
    .replace(/translate\('([\w.]+)'\)/g, (_, key) => "'" + literal(key) + "'")
    .replace(/translate\('([\w.]+)', \{ (\w+)(?:: ([\w.()]+))? \}\)/g,
      (_, key, name, expr) => '`' + literal(key).replaceAll('{' + name + '}', '${' + (expr || name) + '}') + '`')
}
