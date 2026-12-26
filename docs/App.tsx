import { lazy, Suspense, useMemo } from 'react'
import { BrowserRouter as Router, Route, Routes, useParams } from 'react-router-dom'

// oxlint-disable-next-line import/no-unassigned-import -- CSS is imported for its side effect
import './global.css'
// oxlint-disable-next-line import/no-unassigned-import -- CSS is imported for its side effect
import 'github-markdown-css'

/**
 * One component per kind of page, reading the name from the route: absent is the repository root,
 * `image` the image's own changelog, anything else a package. `/CHANGELOG.md` and `/` simply match
 * no `:name`, so they need no separate component.
 *
 * `lazy()` is memoised by name rather than called per render: it returns a new component type every
 * time, and a new type remounts the subtree — losing scroll position, refetching the chunk and
 * re-running effects. `useMemo` is a hint React may discard, which here costs at most that
 * remount.
 */
/* oxlint-disable react/static-components -- each route must remount when its name changes */
const Readme = () => {
  const { name } = useParams<{ name: string }>()
  const Page = useMemo(
    () => lazy(() => (name ? import(`../packages/${name}/README.md`) : import('../README.md'))),
    [name],
  )
  return (
    <Suspense>
      <Page />
    </Suspense>
  )
}

const Changelog = () => {
  const { name } = useParams<{ name: string }>()
  const Page = useMemo(
    () =>
      lazy(() => {
        if (!name) {
          return import('../CHANGELOG.md')
        }
        if (name === 'image') {
          return import('../image/CHANGELOG.md')
        }
        return import(`../packages/${name}/CHANGELOG.md`)
      }),
    [name],
  )
  return (
    <Suspense>
      <Page />
    </Suspense>
  )
}

const Roadmap = () => {
  const Page = useMemo(() => lazy(() => import('../ROADMAP.md')), [])
  return (
    <Suspense>
      <Page />
    </Suspense>
  )
}

const Development = () => {
  const Page = useMemo(() => lazy(() => import('../DEVELOPMENT.md')), [])
  return (
    <Suspense>
      <Page />
    </Suspense>
  )
}

const Agents = () => {
  const Page = useMemo(() => lazy(() => import('../AGENTS.md')), [])
  return (
    <Suspense>
      <Page />
    </Suspense>
  )
}

/* oxlint-enable react/static-components */

const roadmap = <Roadmap />
const development = <Development />
const agents = <Agents />
const changelog = <Changelog />
const readme = <Readme />

export const App = () => (
  <Router>
    <Routes>
      <Route
        path="/ROADMAP.md"
        element={roadmap}
      />
      <Route
        path="/DEVELOPMENT.md"
        element={development}
      />
      <Route
        path="/AGENTS.md"
        element={agents}
      />
      <Route
        path="/README.md"
        element={readme}
      />
      <Route
        path="/CHANGELOG.md"
        element={changelog}
      />
      <Route
        path="/:name/CHANGELOG.md"
        element={changelog}
      />
      <Route
        path="/packages/:name/CHANGELOG.md"
        element={changelog}
      />
      <Route
        path="/packages/:name/README.md"
        element={readme}
      />
      <Route
        path="/packages/:name"
        element={readme}
      />
      <Route
        path="/"
        element={readme}
      />
    </Routes>
  </Router>
)
