#!/usr/bin/env node
/**
 * Launches the Electron dev build with ELECTRON_RUN_AS_NODE removed.
 *
 * Why this exists: that variable makes `electron.exe` behave as plain Node, so
 * Electron never boots and electron-vite's "start electron app" step dies in
 * Node's ESM loader with:
 *
 *   TypeError: Cannot read properties of undefined (reading 'exports')
 *       at cjsPreparseModuleExports (node:internal/modules/esm/translators:379)
 *
 * It is inherited from the parent process, so any terminal hosted inside an
 * Electron application (DeepSeek Harness, and some editor-embedded terminals)
 * passes it down and `npm run dev` fails for no visible reason. The app's own
 * code is not involved.
 *
 * Usage:
 *   node scripts/launch-dev.cjs                    # npm run dev, but safe
 *   node scripts/launch-dev.cjs --mode ui-preview  # sample-data preview build
 *   node scripts/launch-dev.cjs --check            # print what would run, then exit
 */
const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const { join } = require('node:path')

const hadRunAsNode = process.env.ELECTRON_RUN_AS_NODE ?? null
delete process.env.ELECTRON_RUN_AS_NODE

const args = process.argv.slice(2)
const modeIndex = args.indexOf('--mode')
const mode = modeIndex >= 0 ? args[modeIndex + 1] : null
const bin = join(__dirname, '..', 'node_modules', 'electron-vite', 'bin', 'electron-vite.js')

if (args.includes('--check')) {
  console.log(
    JSON.stringify(
      {
        hadElectronRunAsNode: hadRunAsNode,
        nowElectronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
        mode,
        electronVite: bin,
        electronVitePresent: existsSync(bin)
      },
      null,
      2
    )
  )
  process.exit(0)
}

if (!existsSync(bin)) {
  console.error(`electron-vite not found at ${bin}. Run npm install first.`)
  process.exit(1)
}

if (hadRunAsNode) {
  console.log(
    `launch-dev: cleared ELECTRON_RUN_AS_NODE=${hadRunAsNode} (inherited); Electron would not have started.`
  )
}

const child = spawn(process.execPath, [bin, ...(mode ? ['--mode', mode] : [])], {
  stdio: 'inherit',
  env: process.env
})

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
