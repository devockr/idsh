import { spawn } from 'node:child_process'

import type { ForgeFailureCode } from './types.ts'
import { abortReason } from './values.ts'

/** A typed failure to start or speak to the gcb process. */
export class GcbInvocationError extends Error {
  readonly code: ForgeFailureCode

  constructor(code: ForgeFailureCode, message: string) {
    super(message)
    this.name = 'GcbInvocationError'
    this.code = code
  }
}

/** Settings for the `gcb gh` child process. */
export interface GcbClientOptions {
  readonly command: string
  readonly timeoutMs: number
  readonly maxOutputBytes: number
}

/** One finished `gcb gh` invocation. */
export interface GcbCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number | null
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Runs `gcb gh <args>` and returns its output and exit code. gcb owns the allowlist, host account,
 * fixed queries and audit; this process only builds the command line and reads its answer.
 */
export class GcbClient {
  private readonly options: GcbClientOptions

  constructor(options: GcbClientOptions) {
    this.options = options
  }

  /** Run one catalogued `gh` action through gcb. */
  run(args: readonly string[], signal: AbortSignal): Promise<GcbCommandResult> {
    return new Promise<GcbCommandResult>((resolve, reject) => {
      signal.throwIfAborted()
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(this.options.command, ['gh', ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        reject(new GcbInvocationError('unavailable', `gcb could not start: ${errorMessage(error)}`))
        return
      }

      let settled = false
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutBytes = 0
      let stderrBytes = 0

      const childStdout = child.stdout
      const childStderr = child.stderr

      const finish = (error: Error | undefined, output?: GcbCommandResult): void => {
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
        finish(reason instanceof Error ? reason : new Error('gcb gh request aborted'))
      }

      const timer = setTimeout(() => {
        kill()
        finish(
          new GcbInvocationError(
            'unavailable',
            `gcb gh ${args[0] ?? ''} ${args[1] ?? ''} timed out after ${this.options.timeoutMs}ms`,
          ),
        )
      }, this.options.timeoutMs)
      signal.addEventListener('abort', onAbort, { once: true })

      if (childStdout === null || childStderr === null) {
        finish(new GcbInvocationError('unavailable', 'gcb could not start: pipes are unavailable'))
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
          finish(new GcbInvocationError('too-large', 'the gcb gh output exceeds maxOutputBytes'))
          return
        }
        stdoutChunks.push(chunk)
      })
      childStderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length
        if (stderrBytes <= this.options.maxOutputBytes) {
          stderrChunks.push(chunk)
        }
      })
      child.on('close', exitCode => {
        finish(undefined, {
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          exitCode,
        })
      })
    })
  }
}
