import { spawn } from 'node:child_process'

import type { ForgeFailure, ForgeFailureCode } from './types.ts'
import { abortReason, asFailure, isRecord } from './values.ts'

/** A typed gcb reply: a result or a DSH-compatible failure. */
export type GcbResult<T> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: ForgeFailure }

/** A failure to start or speak to the gcb process. */
export class GcbInvocationError extends Error {
  readonly code: ForgeFailureCode

  constructor(code: ForgeFailureCode, message: string) {
    super(message)
    this.name = 'GcbInvocationError'
    this.code = code
  }
}

/** Settings for the `gcb forge` child process. */
export interface GcbClientOptions {
  readonly command: string
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  readonly account?: string
}

interface RunOutput {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
}

const parseEnvelope = (stdout: string): GcbResult<unknown> | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
    return undefined
  }
  if (parsed.ok) {
    return { ok: true, result: parsed.result }
  }
  const failure = asFailure(parsed.error)
  return failure === undefined ? undefined : { ok: false, error: failure }
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Runs `gcb forge <operation> --input -` with one JSON request on stdin and parses the JSON
 * envelope from stdout. The parent process never interprets a query or endpoint: gcb owns the
 * operation and its validation.
 */
export class GcbClient {
  private readonly options: GcbClientOptions

  constructor(options: GcbClientOptions) {
    this.options = options
  }

  /** Ask gcb for one typed read operation. */
  async request<T>(
    operation: string,
    request: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<GcbResult<T>> {
    signal.throwIfAborted()
    const payload =
      this.options.account === undefined ? request : { ...request, account: this.options.account }
    const output = await this.run(operation, payload, signal)
    const parsed = parseEnvelope(output.stdout)
    if (parsed !== undefined) {
      return parsed as GcbResult<T>
    }
    const detail =
      output.stderr.trim() || `gcb forge ${operation} exited with code ${String(output.exitCode)}`
    throw new GcbInvocationError('unavailable', detail)
  }

  private run(
    operation: string,
    payload: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<RunOutput> {
    return new Promise<RunOutput>((resolve, reject) => {
      signal.throwIfAborted()
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(this.options.command, ['forge', operation, '--input', '-'], {
          stdio: ['pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        reject(new GcbInvocationError('unavailable', `gcb could not start: ${errorMessage(error)}`))
        return
      }

      let settled = false
      let stdout = ''
      let stderr = ''
      let stdoutBytes = 0
      let stderrBytes = 0

      const childStdout = child.stdout
      const childStderr = child.stderr
      const childStdin = child.stdin

      const finish = (error: Error | undefined, output?: RunOutput): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (error === undefined) {
          resolve(output ?? { stdout: '', stderr: '', exitCode: null })
        } else {
          reject(error)
        }
      }

      const kill = (): void => {
        if (!child.killed) {
          child.kill('SIGKILL')
        }
      }

      const onAbort = (): void => {
        kill()
        const reason = abortReason(signal)
        finish(reason instanceof Error ? reason : new Error('gcb forge request aborted'))
      }

      const timer = setTimeout(() => {
        kill()
        finish(
          new GcbInvocationError(
            'unavailable',
            `gcb forge ${operation} timed out after ${this.options.timeoutMs}ms`,
          ),
        )
      }, this.options.timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })

      if (childStdout === null || childStderr === null || childStdin === null) {
        finish(new GcbInvocationError('unavailable', `gcb could not start: pipes are unavailable`))
        return
      }

      child.on('error', error => {
        const code = (error as { code?: unknown }).code
        finish(
          code === 'ENOENT'
            ? new GcbInvocationError('tool-missing', `gcb was not found: ${this.options.command}`)
            : new GcbInvocationError('unavailable', `gcb could not start: ${error.message}`),
        )
      })
      childStdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > this.options.maxOutputBytes) {
          kill()
          finish(
            new GcbInvocationError(
              'too-large',
              `gcb forge ${operation} output exceeds maxOutputBytes`,
            ),
          )
          return
        }
        stdout += chunk.toString('utf8')
      })
      childStderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length
        if (stderrBytes <= this.options.maxOutputBytes) {
          stderr += chunk.toString('utf8')
        }
      })
      childStdin.on('error', () => {
        // A child that exits before reading stdin reports EPIPE; the close event owns the outcome.
      })
      child.on('close', exitCode => {
        finish(undefined, { stdout, stderr, exitCode })
      })
      childStdin.end(JSON.stringify(payload))
    })
  }
}
