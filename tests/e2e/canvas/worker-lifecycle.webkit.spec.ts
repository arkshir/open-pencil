import { expect, test } from '#tests/e2e/fixtures'
import { CanvasHelper } from '#tests/helpers/canvas'

/** Number of tab open/close cycles used to catch leaked worker WebGL contexts under WebKit. */
const TAB_CHURN_CYCLES = 6

test.describe('shared render worker lifecycle', () => {
  test('split panes share one render worker and navigate independently', async ({ page }) => {
    await page.goto('/?test&canvasWorker=on')
    const canvas = new CanvasHelper(page)
    await canvas.waitForInit()

    const sceneCanvases = page.getByTestId('scene-canvas-element')
    await expect(sceneCanvases).toHaveCount(1)
    await expect(sceneCanvases.first()).toHaveAttribute('data-ready', '1')
    await expect(sceneCanvases.first()).toHaveAttribute('data-render-thread', 'worker')
    const initialWorkerCount = page.workers().length
    expect(initialWorkerCount).toBe(1)

    await canvas.drawRect(140, 180, 180, 120)
    await page.keyboard.press('ControlOrMeta+Shift+Backslash')

    const panes = page.locator('[data-active-pane]')
    const headers = page.locator('[data-slot="canvas-pane-header"]')
    await expect(panes).toHaveCount(2)
    await expect(sceneCanvases).toHaveCount(2)
    await expect(sceneCanvases.nth(0)).toHaveAttribute('data-ready', '1')
    await expect(sceneCanvases.nth(0)).toHaveAttribute('data-render-thread', 'worker')
    await expect(sceneCanvases.nth(1)).toHaveAttribute('data-ready', '1')
    await expect(sceneCanvases.nth(1)).toHaveAttribute('data-render-thread', 'worker')
    expect(page.workers()).toHaveLength(initialWorkerCount)

    // Zoom right pane independently, then switch left and zoom to 50%.
    const zooms = headers.getByTestId('zoom-dropdown-trigger')
    await expect(zooms.nth(0)).toHaveText(await zooms.nth(1).innerText())
    await page.keyboard.press('ControlOrMeta+=')
    await expect(zooms.nth(1)).not.toHaveText(await zooms.nth(0).innerText())

    await zooms.nth(0).click()
    await page.getByRole('menuitem', { name: 'Zoom to 50%' }).click()
    await expect(zooms.nth(0)).toHaveText('50%')
    await expect(zooms.nth(1)).not.toHaveText('50%')

    // Close the first split pane; the remaining pane stays active on the same shared worker.
    await headers.nth(0).getByRole('button', { name: 'Close view' }).click()
    await expect(panes).toHaveCount(1)
    await expect(sceneCanvases).toHaveCount(1)
    await expect(sceneCanvases.first()).toHaveAttribute('data-ready', '1')
    await expect(sceneCanvases.first()).toHaveAttribute('data-render-thread', 'worker')
    expect(page.workers()).toHaveLength(initialWorkerCount)
    canvas.assertNoErrors()
  })

  test('repeated tab open and close releases worker WebGL contexts without exhausting them', async ({
    page
  }) => {
    test.setTimeout(60_000)
    await page.goto('/?test&canvasWorker=on')
    const canvas = new CanvasHelper(page)
    await canvas.waitForInit()

    const sceneCanvases = page.getByTestId('scene-canvas-element').filter({ visible: true })
    await expect(sceneCanvases).toHaveAttribute('data-render-thread', 'worker')
    const initialWorkerCount = page.workers().length
    expect(initialWorkerCount).toBe(1)

    const tabs = page.getByTestId('tabbar-tab')
    for (let cycle = 0; cycle < TAB_CHURN_CYCLES; cycle++) {
      await page.getByTestId('tabbar-new').click()
      await page.getByTestId('home-new-design').click()
      await expect(tabs).toHaveCount(2)
      await expect(tabs.last()).toHaveAttribute('aria-selected', 'true')
      await expect(sceneCanvases.first()).toHaveAttribute('data-ready', '1')
      await expect(sceneCanvases.first()).toHaveAttribute('data-render-thread', 'worker')
      await expect(page.locator('canvas[data-surface-error]')).toHaveCount(0)

      await tabs.last().click({ button: 'middle' })
      await expect(tabs).toHaveCount(1)
      await expect(sceneCanvases.first()).toHaveAttribute('data-ready', '1')
      await expect(sceneCanvases.first()).toHaveAttribute('data-render-thread', 'worker')
    }

    expect(page.workers()).toHaveLength(initialWorkerCount)
    await expect(page.locator('canvas[data-surface-error]')).toHaveCount(0)
    canvas.assertNoErrors()
  })

  test('recovers mid-session worker crash onto main-thread renderer via keyed canvas remount', async ({
    page
  }) => {
    const crashEventName = 'openpencil:test-crash-worker'
    await page.addInitScript((eventName) => {
      const NativeWorker = globalThis.Worker
      const spawned: Worker[] = []
      class TrackedWorker extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          spawned.push(this)
        }
      }
      Reflect.set(globalThis, 'Worker', TrackedWorker)
      document.addEventListener(eventName, (event) => {
        const target = spawned[0]
        if (!target) return
        event.preventDefault()
        target.dispatchEvent(new ErrorEvent('error', { message: 'Injected worker crash' }))
      })
    }, crashEventName)

    await page.goto('/?test&no-chrome&no-rulers&canvasWorker=on')
    const canvas = new CanvasHelper(page)
    await canvas.waitForInit()

    const sceneCanvas = page.getByTestId('scene-canvas-element')
    await expect(sceneCanvas).toHaveAttribute('data-ready', '1')
    await expect(sceneCanvas).toHaveAttribute('data-render-thread', 'worker')

    await sceneCanvas.evaluate((el) => {
      el.setAttribute('data-test-before-crash', '1')
    })
    const crashed = await page.evaluate(
      (eventName) => !document.dispatchEvent(new CustomEvent(eventName, { cancelable: true })),
      crashEventName
    )
    expect(crashed).toBe(true)

    // Keyed remount replaces the transferred <canvas> element and recovers on the main thread.
    await expect(sceneCanvas).toHaveAttribute('data-render-thread', 'main')
    await expect(sceneCanvas).toHaveAttribute('data-ready', '1')
    await expect(page.locator('canvas[data-test-before-crash]')).toHaveCount(0)
    await expect(page.locator('canvas[data-surface-error]')).toHaveCount(0)
    canvas.assertNoErrors()
  })
})
