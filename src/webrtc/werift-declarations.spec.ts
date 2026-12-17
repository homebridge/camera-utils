import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

/**
 * The bridge takes its werift types from the package itself. werift 0.28.0 to 0.29.3 shipped declaration files
 * that did not compile, so this project used to carry its own stand-in types; 0.29.4 fixed them.
 */
const configPath = fileURLToPath(new URL('../../tsconfig.json', import.meta.url))

function program(): ts.Program {
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, { skipLibCheck: false }, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'))
    },
  })
  if (!parsed) {
    throw new Error(`could not read ${configPath}`)
  }
  return ts.createProgram(parsed.fileNames, parsed.options)
}

function describeDiagnostics(diagnostics: readonly ts.Diagnostic[]): string[] {
  return diagnostics.map(d => `${d.file?.fileName ?? ''}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
}

describe('werift type declarations', () => {
  it('compile with the package source, without skipLibCheck', () => {
    expect(describeDiagnostics(ts.getPreEmitDiagnostics(program()))).toEqual([])
  }, 30_000)

  it('stay out of the published declarations, so werift remains an optional peer', () => {
    const declarations: string[] = []
    program().emit(undefined, (fileName, text) => {
      if (fileName.endsWith('.d.ts') && /\bwerift['"]/.test(text)) {
        declarations.push(fileName)
      }
    }, undefined, true)
    expect(declarations).toEqual([])
  }, 30_000)
})
