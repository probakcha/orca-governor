export function parse(source: string, options: {
  sourceType: 'unambiguous'
  plugins: string[]
  attachComment: false
}): { program: unknown }
