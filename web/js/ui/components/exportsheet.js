/** Export a set of interpreted lines: subtitles (SRT/VTT), transcript (TXT), spreadsheet (CSV), data (JSON), translation memory (TMX). */
import { h, mount } from '../../core/dom.js';
import { t, i18n } from '../../core/i18n.js';
import { downloadFile, copyText, stamp } from '../../core/util.js';
import { icon } from '../icons.js';
import { toast } from '../toast.js';

const FORMATS = [
  { id: 'srt', icon: 'captions', mime: 'application/x-subrip', fn: 'toSrt', cues: true },
  { id: 'vtt', icon: 'captions', mime: 'text/vtt', fn: 'toVtt', cues: true },
  { id: 'txt', icon: 'type', mime: 'text/plain', fn: 'toTxt' },
  { id: 'csv', icon: 'table', mime: 'text/csv', fn: 'toCsv' },
  { id: 'tmx', icon: 'database', mime: 'application/x-tmx+xml', fn: 'toTmx' },
  { id: 'json', icon: 'box', mime: 'application/json', fn: 'toJson' },
];

/**
 * @param {typeof import('../../app.js').app} app
 * @param {{segments: import('../../types.js').Segment[], title?: string, name?: string}} opts
 */
export async function openExportSheet(app, opts) {
  const exportsMod = await import('../../l10n/exports.js');
  const segments = opts.segments.filter((seg) => seg.source?.text && seg.target?.text);
  /** @type {'bilingual'|'target'|'source'} */
  let which = 'bilingual';

  const body = h('div.stack');
  const sheet = app.openSheet({ title: t('common.export.title'), body });

  /** @param {typeof FORMATS[number]} format */
  function build(format) {
    const meta = { title: opts.title || 'l10n', createdAt: new Date().toISOString() };
    if (format.cues) {
      const cues = exportsMod.buildCues(segments, { which });
      return exportsMod[format.fn](cues, meta);
    }
    return exportsMod[format.fn](segments, { ...meta, which });
  }

  /** @param {typeof FORMATS[number]} format */
  function save(format) {
    try {
      const text = build(format);
      const base = (opts.name || opts.title || 'l10n').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'l10n';
      downloadFile(`${base}-${stamp()}.${format.id}`, format.mime, text);
      toast.ok(t('common.export.saved', { format: format.id.toUpperCase() }));
    } catch (err) {
      console.error('[export] failed', err);
      toast.bad(app.errorText(err));
    }
  }

  function render() {
    mount(body, [
      h('p.muted', t('common.export.lead', { count: segments.length })),
      h('div.field', [
        h('span.label', t('common.export.which')),
        h('div.seg', { role: 'group', 'aria-label': t('common.export.which') }, /** @type {const} */ (['bilingual', 'target', 'source']).map((value) => h('button', {
          type: 'button', 'aria-pressed': String(which === value), onclick: () => { which = value; render(); },
        }, t(`common.export.which.${value === 'bilingual' ? 'both' : value}`)))),
      ]),
      h('div.list', FORMATS.map((format) => h('button.row', { type: 'button', disabled: !segments.length, onclick: () => save(format) }, [
        h('div.avatar-mark', [icon(format.icon)]),
        h('div.row-main', [
          h('div.row-title', t(`common.export.format.${format.id}`)),
          h('div.row-sub', t(`common.export.hint.${format.id}`)),
        ]),
        icon('download'),
      ]))),
      h('div.cluster', [
        h('button.btn.btn-outline', {
          type: 'button', disabled: !segments.length,
          onclick: async () => {
            const text = exportsMod.toTxt(segments, { which });
            if (await copyText(text)) toast.ok(t('common.copied'));
          },
        }, [icon('copy', { class: 'icon-sm' }), t('common.export.copy')]),
        h('span.small.faint', { lang: i18n.locale }, t('common.export.local')),
      ]),
    ]);
  }
  render();
  return sheet;
}
