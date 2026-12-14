// The whole trick, in one property — and one check before granting it.
//
// dsh computes `ctx.connection.isLoopback` from the page's own authority and refuses
// to be convinced otherwise — upstream puts it plainly: "Only a shell that assembles
// its own transport can set this; served pages never carry the global at all". Every
// privileged affordance hangs off that one boolean (`ui-settings` picks "host" vs
// "memory" persistence, `ui-settings-general` builds its document controller only
// when true, the Cordis runner reads it too).
//
// A self-hosted deployment that is reached over the LAN or the internet wants that
// surface anyway. The image used to get it by patching dsh's installed JavaScript at
// build time; this does the same thing at runtime, in the browser, where the flag
// lives — installable, visible, and removable without touching dsh.
//
// It grants the surface only to a page this deployment actually serves: loopback, the
// listener's own bind literal, or an authority the host declared (`dsh web
// --trusted-host`, i.e. `DSH_TRUSTED_HOSTS`). dsh's fence around its own `/api` accepts
// exactly that set, so this follows it instead of privileging whoever can load the page.
// The verdict comes from the host half, because the browser cannot judge it: /idsh/trusted.
//
// This is deliberately an exception to a designed boundary. Read the package README
// before installing it.
globalThis.__ModuleLoader__.load({
  id: '@idsh/privileged-ui',
  factory: () => {
    const module: { exports: Record<string, unknown> } = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const isObject = (value: unknown): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null

    const isLoopbackOf = (value: unknown): value is { isLoopback: boolean } =>
      isObject(value) && typeof value.isLoopback === 'boolean'

    /** The marker for a connection whose flag cannot be read, naming what it was instead. */
    const missingFlag = (connection: unknown): string =>
      'SELF-CHECK-FAILED connection.isLoopback is ' +
      typeof (isObject(connection) ? connection.isLoopback : undefined)

    /** Write the flag, reporting a frozen one; false means the page cannot be privileged. */
    const writeFlag = (connection: { isLoopback: boolean }): boolean => {
      try {
        connection.isLoopback = true
        return true
      } catch (error) {
        mark(
          'SELF-CHECK-FAILED not writable: ' +
            (error instanceof Error ? error.message : String(error)),
        )
        return false
      }
    }

    /** The gateway's own copy of the flag, which is what the settings pages read. */
    const factsOf = (services: unknown): unknown => {
      const remote = isObject(services) ? services.remote : undefined
      return isObject(remote) ? remote.$host : undefined
    }

    const MARK = 'idshPrivileged'

    // dsh's sign-in accepts only an http loopback callback with an explicit port; a reverse-proxied
    // page cannot offer its own origin, so the wrapper names one the Platform accepts and carries the
    // address the browser ends on back by hand.
    const ACCOUNT_CALLBACK_ORIGIN = 'http://localhost:15081'
    const ACCOUNT_LOGIN_MARK = 'idshAccountLogin'
    const LOOPBACK_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/?$/iu
    const ACCOUNT_CALLBACK_PATH = '/idsh/account/callback'
    const PANEL_CLASS = 'idsh-account-login'
    const PANEL_STYLE_ID = 'idsh-account-login-style'
    const PANEL_CSS = `
.${PANEL_CLASS} { display: flex; flex-direction: column; gap: 8px; width: 100%; box-sizing: border-box; margin: 12px 0 0; padding: 0 24px; color: var(--dsw-alias-label-primary, inherit); font: inherit; }
.${PANEL_CLASS} label { color: var(--dsw-alias-label-secondary, inherit); font-size: 13px; line-height: 18px; }
.${PANEL_CLASS}-row { display: flex; gap: 8px; align-items: center; }
.${PANEL_CLASS}-input { flex: 1; min-width: 0; height: 36px; box-sizing: border-box; padding: 0 12px; border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l3, #0000001f)); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2, transparent)); color: inherit; font: inherit; font-size: 14px; line-height: 22px; outline: none; }
.${PANEL_CLASS}-input:focus-visible { border-color: var(--dsw-alias-state-business-primary, #4176e6); }
.${PANEL_CLASS}-input::placeholder { color: var(--dsw-alias-label-tertiary, inherit); }
.${PANEL_CLASS}-submit { flex: none; height: 36px; min-width: 72px; white-space: nowrap; box-sizing: border-box; padding: 0 16px; border: 0; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary, #0f1115)); color: var(--dsw-alias-label-primary-foreground, #fff); font: inherit; font-size: 14px; line-height: 22px; font-weight: 500; cursor: pointer; }
.${PANEL_CLASS}-submit:disabled { cursor: not-allowed; opacity: .4; }
@media (hover: hover) { .${PANEL_CLASS}-submit:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover, #43454a); } }
.${PANEL_CLASS}-status { color: var(--dsw-alias-label-secondary, inherit); font-size: 12px; line-height: 18px; }
.${PANEL_CLASS}-status:empty { display: none; }
`

    /** Set when this plugin is disposed, and read again before the flag is written. */
    let disposed = false

    // A sign-in attempt this browser started; the host attempt is shared, so another client's
    // waiting attempt must not put the paste panel on a page that has no dialog open.
    let ownAttemptId: string | undefined
    /**
     * Tells the paste panel that an attempt id just arrived; joining a waiting attempt emits no
     * event.
     */
    let refreshAccountPanel: (() => void) | undefined

    // A one-glance marker and a console line: the image's build-time patch fails the
    // build when dsh moves, and a runtime patch has to fail just as loudly instead of
    // rotting quietly. `document.body.dataset.idshPrivileged` is the whole report.
    function mark(state: string): void {
      try {
        document.body.dataset[MARK] = state
      } catch {}
      console.log('[privileged-ui] ' + state)
    }

    function markAccountLogin(state: string): void {
      try {
        document.body.dataset[ACCOUNT_LOGIN_MARK] = state
      } catch {}
      console.log('[privileged-ui] account login: ' + state)
    }

    exports.name = '@idsh/privileged-ui'
    // `remote` is read below for the report, and cordis throws when a plugin touches a
    // service it did not inject — that throw is what made the first version inactive.
    exports.inject = ['connection', 'remote']

    /**
     * Whether this deployment serves the page that is asking. The host answers it — see ./index —
     * with the same fence dsh runs for its own /api, so loopback forms, IPv6, default ports and the
     * declared authorities are all judged in one place, not here.
     */
    async function mayBePrivileged(): Promise<boolean> {
      try {
        const response = await fetch('/idsh/trusted', {
          headers: { accept: 'application/json' },
        })
        if (!response.ok) {
          return false
        }
        const body = (await response.json()) as { trusted?: unknown }
        return body.trusted === true
      } catch {
        return false
      }
    }

    function apply(ctx: PluginContext): void {
      // A disposal while the list is in flight must not leave the flag written with no handler to
      // undo it: `grant` writes before it registers its effect, so a call after disposal would set
      // the flag and then be refused the teardown. Nothing awaits between the check below and the
      // write, so the flag cannot slip through once this is set.
      ctx.effect(() => () => {
        disposed = true
      })
      void mayBePrivileged().then(allowed => {
        if (disposed) {
          return
        }
        if (!allowed) {
          mark('SELF-CHECK-FAILED not-a-served-authority:' + location.host)
          return
        }
        grant(ctx)
        installAccountLogin(ctx)
      })
    }

    /** Read one service off a scope without naming a type this bundle does not import. */
    function serviceOf(host: unknown, name: string): unknown {
      const get = isObject(host) ? host.get : undefined
      return typeof get === 'function'
        ? (get as (this: unknown, service: string) => unknown).call(host, name)
        : undefined
    }

    /**
     * Make the built-in sign-in usable from a reverse-proxied page. dsh's flow only accepts a
     * loopback callback origin, so the page origin is rewritten to one; the browser cannot reach
     * that loopback listener, so the address it ends on is pasted back into a panel and replayed
     * through the host half.
     */
    function installAccountLogin(ctx: PluginContext): void {
      // A page dsh already serves on a loopback http origin needs no wrapper: its own origin is the
      // callback the Platform accepts, and the browser can reach it.
      if (LOOPBACK_ORIGIN.test(location.origin)) {
        return
      }
      ctx.inject(['remote.account'], scope => {
        const account = serviceOf(scope, 'remote.account')
        if (!isObject(account)) {
          markAccountLogin('SELF-CHECK-FAILED remote.account is ' + typeof account)
          return
        }
        const descriptor = Object.getOwnPropertyDescriptor(account, 'startSignIn')
        if (
          descriptor === null ||
          descriptor === undefined ||
          typeof descriptor.get !== 'function'
        ) {
          markAccountLogin('SELF-CHECK-FAILED startSignIn has no accessor')
          return
        }
        const getter = descriptor.get
        try {
          Object.defineProperty(account, 'startSignIn', {
            configurable: true,
            enumerable: true,
            get(this: unknown): unknown {
              const original = getter.call(this) as (...args: unknown[]) => unknown
              return (client: unknown, callbackOrigin: unknown, loginSource: unknown): unknown => {
                const origin =
                  typeof callbackOrigin === 'string' && !LOOPBACK_ORIGIN.test(callbackOrigin)
                    ? ACCOUNT_CALLBACK_ORIGIN
                    : callbackOrigin
                const remember = (value: unknown): unknown => {
                  if (isObject(value) && value.ok === true && isObject(value.value)) {
                    const attempt = value.value.attempt
                    if (isObject(attempt) && typeof attempt.id === 'string') {
                      ownAttemptId = attempt.id
                      refreshAccountPanel?.()
                    }
                  }
                  return value
                }
                const outcome = original(client, origin, loginSource)
                return isObject(outcome) && typeof outcome.then === 'function'
                  ? (outcome as unknown as Promise<unknown>).then(remember)
                  : remember(outcome)
              }
            },
          })
        } catch (error) {
          markAccountLogin(
            'SELF-CHECK-FAILED not writable: ' +
              (error instanceof Error ? error.message : String(error)),
          )
          return
        }
        markAccountLogin('patched:' + ACCOUNT_CALLBACK_ORIGIN)
        scope.effect(() => () => {
          try {
            Object.defineProperty(account, 'startSignIn', descriptor)
          } catch {}
        })
      })
      ctx.inject(['accountUi'], scope => {
        const accountUi = serviceOf(scope, 'accountUi')
        if (!isObject(accountUi)) {
          markAccountLogin('SELF-CHECK-FAILED accountUi is ' + typeof accountUi)
          return
        }
        installAccountPanel(scope, accountUi)
      })
    }

    interface PanelText {
      hint: string
      submit: string
      submitting: string
      ok: string
      fail: string
    }

    function panelText(): PanelText {
      return (navigator.language || '').toLowerCase().startsWith('zh')
        ? {
            hint: '登录完成后，把地址栏里那个打不开的 localhost 地址粘贴到这里：',
            submit: '完成登录',
            submitting: '正在验证…',
            ok: '已登录',
            fail: '验证失败：',
          }
        : {
            hint: 'After signing in, paste the failed localhost address from the address bar:',
            submit: 'Complete sign-in',
            submitting: 'Checking…',
            ok: 'Signed in',
            fail: 'Failed: ',
          }
    }

    function subscribe(
      host: unknown,
      event: string,
      listener: () => void,
    ): (() => void) | undefined {
      const on = isObject(host) ? host.on : undefined
      if (typeof on !== 'function') {
        return undefined
      }
      const off: unknown = (
        on as (this: unknown, event: string, listener: () => void) => unknown
      ).call(host, event, listener)
      return typeof off === 'function'
        ? () => {
            ;(off as () => void).call(host)
          }
        : undefined
    }

    function isWaiting(accountUi: Record<string, unknown>): boolean {
      const getSnapshot = accountUi.getSnapshot
      if (typeof getSnapshot !== 'function' || ownAttemptId === undefined) {
        return false
      }
      try {
        const snapshot = (getSnapshot as () => unknown).call(accountUi)
        if (!isObject(snapshot)) {
          return false
        }
        const view = snapshot.view
        const attempt = isObject(view) ? view.attempt : undefined
        return (
          isObject(attempt) && attempt.id === ownAttemptId && attempt.phase === 'waiting-browser'
        )
      } catch {
        return false
      }
    }

    async function submitPanel(
      input: HTMLInputElement,
      button: HTMLButtonElement,
      status: HTMLElement,
      text: PanelText,
    ): Promise<void> {
      const value = input.value.trim()
      if (value === '') {
        return
      }
      button.disabled = true
      status.textContent = text.submitting
      try {
        const response = await fetch(ACCOUNT_CALLBACK_PATH, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ url: value }),
        })
        const body = (await response.json()) as { ok?: unknown; reason?: unknown }
        if (body.ok === true) {
          status.textContent = text.ok
          input.value = ''
        } else {
          status.textContent =
            text.fail + (typeof body.reason === 'string' ? body.reason : String(response.status))
        }
      } catch (error) {
        status.textContent = text.fail + (error instanceof Error ? error.message : String(error))
      } finally {
        button.disabled = false
      }
    }

    function buildPanel(text: PanelText): HTMLFormElement {
      const form = document.createElement('form')
      form.className = PANEL_CLASS
      const label = document.createElement('label')
      label.textContent = text.hint
      label.htmlFor = 'idsh-account-callback-url'
      const row = document.createElement('div')
      row.className = PANEL_CLASS + '-row'
      const input = document.createElement('input')
      input.id = 'idsh-account-callback-url'
      input.className = PANEL_CLASS + '-input'
      input.type = 'url'
      input.inputMode = 'url'
      input.placeholder = ACCOUNT_CALLBACK_ORIGIN + '/oauth/callback?...'
      input.autocomplete = 'off'
      const button = document.createElement('button')
      button.type = 'submit'
      button.className = PANEL_CLASS + '-submit'
      button.textContent = text.submit
      const status = document.createElement('div')
      status.className = PANEL_CLASS + '-status'
      status.setAttribute('role', 'status')
      row.append(input, button)
      form.append(label, row, status)
      form.addEventListener('submit', event => {
        event.preventDefault()
        void submitPanel(input, button, status, text)
      })
      return form
    }

    function installAccountPanel(scope: PluginContext, accountUi: Record<string, unknown>): void {
      const text = panelText()
      let panel: HTMLFormElement | undefined
      let observer: MutationObserver | undefined
      const style = document.createElement('style')
      style.id = PANEL_STYLE_ID
      style.textContent = PANEL_CSS
      if (document.getElementById(PANEL_STYLE_ID) === null) {
        document.head.append(style)
      }
      const dialogOf = (): HTMLElement | undefined => {
        const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
        const dialog = dialogs[dialogs.length - 1]
        return dialog instanceof HTMLElement ? dialog : undefined
      }
      const contentOf = (dialog: HTMLElement): HTMLElement => {
        const first = dialog.firstElementChild
        return first instanceof HTMLElement && first.tagName !== 'FORM' ? first : dialog
      }
      const stopWatching = (): void => {
        observer?.disconnect()
        observer = undefined
      }
      const update = (): void => {
        if (!isWaiting(accountUi)) {
          stopWatching()
          panel?.remove()
          panel = undefined
          return
        }
        // The dialog is rendered by the account plugin; the panel lives inside it so the modal's
        // focus scope can reach the field. Watch for the dialog, and for it re-rendering over the
        // panel while the attempt is still waiting.
        if (observer === undefined) {
          observer = new MutationObserver(update)
          observer.observe(document.body, { childList: true, subtree: true })
        }
        if (panel !== undefined && panel.isConnected) {
          return
        }
        panel = undefined
        const dialog = dialogOf()
        if (dialog === undefined) {
          return
        }
        panel = buildPanel(text)
        contentOf(dialog).append(panel)
      }
      refreshAccountPanel = update
      const off = subscribe(scope, 'account-ui/change', update)
      scope.effect(() => () => {
        off?.()
        stopWatching()
        panel?.remove()
        panel = undefined
        style.remove()
        if (refreshAccountPanel === update) {
          refreshAccountPanel = undefined
        }
      })
      update()
    }

    /**
     * The half that writes the flag. Split from `apply` so the decision above can be asynchronous —
     * the list it needs is a request — while this stays exactly what it was: a synchronous write,
     * reported, and undone on disposal.
     */
    function grant(ctx: PluginContext): void {
      if (disposed) {
        return
      }
      // The one place this package reaches past the published client types, and it is the point of
      // the package: dsh's `Context` does not declare `connection` or `remote` for client plugins,
      // and it declares the flag `readonly` on the host side, because a served page is not supposed
      // to write it at all. Stating the shape here is smaller than a hand-written context interface
      // and keeps everything else — `ctx.effect` included — checked against dsh's own types.
      const services: unknown = ctx
      const connection = isObject(services) ? services.connection : undefined
      if (!isLoopbackOf(connection)) {
        mark(missingFlag(connection))
        return
      }
      const before = connection.isLoopback
      if (!writeFlag(connection)) {
        return
      }
      // Whether the consumers can see this depends on when they read it: the gateway copies the
      // flag into its `$host` facts when it activates, and the settings pages read
      // `$host.isLoopback`. So the flag alone is not the point — a live gateway that still says false
      // is the activation-order regression this package exists to prevent, and it has to fail as
      // loudly as a property that cannot be written. A profile with no gateway at all reports
      // undefined, which is not judged.
      const facts = factsOf(services)
      const host = isLoopbackOf(facts) ? facts.isLoopback : undefined
      const state = 'connection:' + before + '->' + connection.isLoopback + ' host:' + host
      const visible = host !== false
      // The one ordering outcome that is still repairable: a live gateway that copied `false` before
      // this plugin activated. The settings pages read these facts, so writing them reaches every
      // reader that has not cached the value itself — and the marker below still reports that the
      // gateway had it wrong, so the regression is visible rather than quietly papered over.
      let repaired = false
      if (host === false && isObject(facts)) {
        try {
          facts.isLoopback = true
          repaired = true
        } catch {}
      }
      mark(visible ? state : 'SELF-CHECK-FAILED ' + state)
      // cordis's own teardown: the effect body returns what undoes it — including the facts above,
      // or a dropped package would leave the pages it privileged still privileged.
      ctx.effect(() => () => {
        try {
          connection.isLoopback = before
        } catch {}
        if (repaired && isObject(facts)) {
          try {
            facts.isLoopback = host
          } catch {}
        }
      })
    }

    exports.apply = apply

    return module.exports
  },
})
