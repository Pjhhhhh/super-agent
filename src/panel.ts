/** @author Pjh */
import { PANEL_SCRIPT_ATTENTION } from './panel/script-attention.ts'
import { PANEL_SCRIPT_CORE } from './panel/script-core.ts'
import { PANEL_SCRIPT_FORMATTERS } from './panel/script-formatters.ts'
import { PANEL_SCRIPT_OVERVIEW } from './panel/script-overview.ts'
import { PANEL_SCRIPT_VIEWS } from './panel/script-views.ts'
import { PANEL_STYLE_BASE } from './panel/style-base.ts'
import { PANEL_STYLE_VIEWS } from './panel/style-views.ts'

const PANEL_STYLE = `${PANEL_STYLE_BASE}\n${PANEL_STYLE_VIEWS}`

const PANEL_SCRIPT = [
  PANEL_SCRIPT_CORE,
  PANEL_SCRIPT_FORMATTERS,
  PANEL_SCRIPT_OVERVIEW,
  PANEL_SCRIPT_ATTENTION,
  PANEL_SCRIPT_VIEWS,
].join('\n')

export function renderPanelHtml(): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">`,
    '<title>Super Agent</title>',
    `<style>${PANEL_STYLE}</style>`,
    '</head>',
    '<body>',
    '<main id="app"></main>',
    `<script>${PANEL_SCRIPT}</script>`,
    '</body>',
    '</html>',
  ].join('\n')
}
