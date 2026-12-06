import type { Plugin, UserConfig } from 'vite'

/** The module that points Core at the files Vite serves (`runtime-assets/install.ts`). */
const RUNTIME_ASSETS_MODULE = '@open-pencil/core/runtime-assets/install'
const CANVAS_WORKER_MODULE = '@open-pencil/core/canvas/worker'
const INSTALLED_CANVAS_WORKER_SUFFIX = '/@open-pencil/core/dist/canvas/worker/worker.js'

/**
 * Workspace apps alias `@open-pencil/core` straight to its TypeScript source, which holds Vite
 * `?raw` `.sksl` imports that Rolldown's dependency pre-bundler cannot read; only installed `dist`
 * copies need pre-bundling in `vite dev`.
 */
function aliasesCoreToSource(userConfig: UserConfig): boolean {
  const alias = userConfig.resolve?.alias
  if (!alias) return false
  if (Array.isArray(alias)) {
    return alias.some((entry) =>
      typeof entry.find === 'string'
        ? entry.find === '@open-pencil/core' || entry.find === CANVAS_WORKER_MODULE
        : entry.find.test(CANVAS_WORKER_MODULE)
    )
  }
  return '@open-pencil/core' in alias || CANVAS_WORKER_MODULE in alias
}

export interface OpenPencilPluginOptions {
  /**
   * Adds the setup module to `index.html` ahead of the app's own scripts (default `true`). Turn
   * it off to import `@open-pencil/core/runtime-assets/install` yourself, as an app without an
   * `index.html`, or one that loads Core behind a gate of its own, does.
   */
  inject?: boolean
}

/**
 * Serves the files OpenPencil's engine loads at run time, CanvasKit's WebAssembly, the bundled
 * fonts, and HarfBuzz's subsetter, and points Core at them, so an app that uses
 * `@open-pencil/core` or `@open-pencil/vue` needs no setup of its own beyond adding this plugin.
 */
export function openPencil(options: OpenPencilPluginOptions = {}): Plugin {
  const inject = options.inject ?? true
  let serving = false
  return {
    name: 'open-pencil:assets',
    enforce: 'pre',
    // Core's canvas render worker is a `{ type: 'module' }` worker whose WASM dependencies
    // (such as HarfBuzz) use top-level `await`, which Vite's default `'iife'` worker format rejects.
    // Pre-bundling the worker runtime subpath keeps its transitive CJS dependencies valid ESM when
    // Vite dev serves `worker.js?worker_file&type=module` directly out of `node_modules/`.
    config(userConfig, env) {
      serving = env.command === 'serve'
      const prebundleWorker = serving && !aliasesCoreToSource(userConfig)
      return {
        worker: { format: 'es' },
        ...(prebundleWorker ? { optimizeDeps: { include: [CANVAS_WORKER_MODULE] } } : {})
      }
    },
    resolveId(id, importer) {
      if (
        serving &&
        id === './runtime.js' &&
        importer?.split('?')[0].replaceAll('\\', '/').endsWith(INSTALLED_CANVAS_WORKER_SUFFIX)
      ) {
        return this.resolve(CANVAS_WORKER_MODULE, undefined, { skipSelf: true })
      }
      return undefined
    },
    // The module is pre-bundled like the rest of Core, so it sets the locators on the copy of
    // Core the app imports; Vite's pre-bundling keeps its `?url` imports for its asset handling.
    transformIndexHtml: {
      // Before Vite's own pass, which bundles the script with the page's in a build.
      order: 'pre',
      handler() {
        if (!inject) return []
        return [
          {
            tag: 'script',
            attrs: { type: 'module' },
            children: `import ${JSON.stringify(RUNTIME_ASSETS_MODULE)}`,
            injectTo: 'head-prepend'
          }
        ]
      }
    }
  }
}
