/**
 * Browser half of dsh-sidebar-chat.
 *
 * One native right-sidebar tab (`kind: 'sidebar-chat'`) holding a chat that is
 * not tied to a working directory: pick a model, type, drop in images, send.
 * Everything the tab shows comes from the host half's `/dsh-sidebar-chat/*`
 * routes — the model catalog, the transcripts, the temp-file uploads, and one
 * server-sent-event stream per turn.
 *
 * The UI is built from the shell's own component kit,
 * `@deepseek-ai/dsh-client-ui-primitives` — a frozen platform word whose
 * stylesheet is already in the page — so the tab is made of the same buttons,
 * menus, tooltips, icons, markdown renderer, disclosures and image lightbox
 * the rest of the application uses, styled by the same design tokens. A kit
 * that is missing or older than this plugin degrades to plain elements rather
 * than an empty tab (see `loadUi`).
 *
 * The bundle is build-free plain JavaScript in the module-loader CJS form, so
 * the whole plugin stays editable in the profile without a toolchain; React and
 * the kit are the only dependencies, and both are platform words.
 *
 * @module dsh-sidebar-chat/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-sidebar-chat',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement

    /**
     * The chrome vocabulary the shell's Markdown component reads while it
     * renders.
     *
     * This object must be COMPLETE, not merely non-null: the kit dereferences
     * it without defaults, so a fenced code block reaches
     * `labels.code.copyLabel`, and footnotes reach `labels.footnotes`. An
     * incomplete bag throws mid-render, and the sidebar slot runtime answers a
     * crashing entry by retiring it — the tab then paints nothing at all for
     * the rest of the page's life. The shape mirrors the shell's own builder
     * (`markdownLabels()` in `@deepseek-ai/dsh-client-ui-chat`).
     *
     * The identity is also load-bearing: a new object drops the streaming
     * render cache mid-message, so it stays frozen and reference-stable, and
     * the copy is localized here rather than read from the shell — this plugin
     * owns its own strings.
     */
    var MARKDOWN_LABELS = Object.freeze({
      code: Object.freeze({
        copyLabel: '复制代码',
        copiedLabel: '已复制',
        toolbarLabels: Object.freeze({
          codeLabel: '代码',
          wrapLabel: '自动换行',
          unwrapLabel: '取消自动换行',
        }),
      }),
      footnotes: '脚注',
    })

    /** Package id: equals the Loader row name and the host plugin's name. */
    var PLUGIN_ID = 'dsh-sidebar-chat'
    /** The tab record's discriminator, and this plugin's own kind. */
    var KIND = 'sidebar-chat'
    /** Globally unique type id; also the key its two slot bodies register under. */
    var TYPE_ID = PLUGIN_ID + '/panel'
    /** Path prefix the host half owns. */
    var ROUTE = '/dsh-sidebar-chat'
    /** Style element id, so a reload replaces rather than stacks stylesheets. */
    var STYLE_ID = 'dsh-sidebar-chat-style'
    /** Where the tab remembers which conversation it was showing. */
    var LAST_CONVERSATION_KEY = 'dsh-sidebar-chat:last-conversation'
    /** Where a new conversation takes its starting model from. */
    var LAST_MODEL_KEY = 'dsh-sidebar-chat:last-model'
    /** Tab title, and the fallback chip label before a conversation exists. */
    var TAB_TITLE = '聊天'
    /** Image types the host accepts. */
    var IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
    /**
     * How long one image may take to read its dimensions and upload.
     *
     * The composer disables sending while `uploading > 0`, so an upload that
     * never settles (a stalled fetch, a codec that never fires onload) must not
     * be able to wedge the composer forever: both steps fall back after this.
     */
    var UPLOAD_TIMEOUT_MS = 30000
    /** Reading the image's natural size is local and should be quick. */
    var IMAGE_SIZE_TIMEOUT_MS = 5000

    // ── the shell's component kit ───────────────────────────────────────────

    /**
     * A minimal stand-in for the shell kit.
     *
     * It exists so a deployment whose kit is absent (or renamed upstream) still
     * renders a usable tab: every element the real kit would draw has a plain
     * equivalent here, styled by this plugin's own stylesheet.
     *
     * @param icons - the fallback glyph set.
     * @returns the stand-in component faces.
     */
    function fallbackUi(icons) {
      /**
       * A plain button; the kit's own props (`variant`, `size`, `icon`) are honoured
       * only as far as this plugin's stylesheet can express them.
       */
      function Button(props) {
        var rest = Object.assign({}, props)
        var icon = rest.icon
        var variant = rest.variant
        var size = rest.size
        delete rest.icon
        delete rest.variant
        delete rest.size
        return h(
          'button',
          Object.assign({ type: 'button' }, rest, {
            className: 'dsh-sc-fbButton dsh-sc-fbButton-' + (variant || 'ghost') + ' dsh-sc-fbButton-' + (size || 'md') + (props.className ? ' ' + props.className : ''),
          }),
          icon != null ? h('span', { className: 'dsh-sc-fbIcon' }, icon) : null,
          props.children,
        )
      }

      /** A pill chip; interactive when it carries an `onClick`. */
      function Pill(props) {
        var tag = props.onClick ? 'button' : 'span'
        var rest = Object.assign({}, props)
        delete rest.active
        delete rest.children
        if (tag === 'button') rest.type = 'button'
        return h(
          tag,
          Object.assign({}, rest, {
            className: 'dsh-sc-fbPill' + (props.active ? ' dsh-sc-fbPillActive' : '') + (props.className ? ' ' + props.className : ''),
          }),
          props.children,
        )
      }

      /** A tooltip: the anchor plus a native title, so the label survives without CSS. */
      function Tooltip(props) {
        return h('span', { className: 'dsh-sc-fbTooltip', title: props.label }, props.children)
      }

      /**
       * A dropdown card. Submenus are flattened into the list, which keeps every
       * option reachable without the kit's nested positioning.
       */
      function Menu(props) {
        var anchorClass = 'dsh-sc-fbAnchor' + (props.className ? ' ' + props.className : '')
        if (props.open !== true) return h('span', { className: anchorClass }, props.anchor)
        var rows = []
        /** Append one data row, or a group label, from either level of the menu. */
        var pushRow = (entry, nested) => {
          if (entry.type === 'separator') {
            rows.push(h('div', { className: 'dsh-sc-fbMenuSep', key: 'sep-' + entry.id }))
            return
          }
          if (entry.type === 'label') {
            rows.push(h('div', { className: 'dsh-sc-fbMenuLabel', key: 'label-' + entry.id, 'data-menu-label': entry.text }, entry.text))
            return
          }
          rows.push(
            h(
              'button',
              {
                type: 'button',
                key: entry.id,
                className: 'dsh-sc-fbMenuItem' + (nested ? ' dsh-sc-fbMenuItemNested' : '') + (entry.danger ? ' dsh-sc-fbMenuItemDanger' : ''),
                disabled: entry.disabled === true,
                'data-menu-item': entry.id,
                onClick: () => {
                  props.onClose && props.onClose()
                  props.onSelect && props.onSelect(entry.id)
                },
              },
              entry.icon != null ? h('span', { className: 'dsh-sc-fbIcon' }, entry.icon) : null,
              h('span', { className: 'dsh-sc-fbMenuLabelText' }, entry.label),
            ),
          )
          if (Array.isArray(entry.submenu)) for (const sub of entry.submenu) pushRow(sub, true)
        }
        for (const entry of props.items || []) pushRow(entry, false)
        return h(
          'span',
          { className: anchorClass },
          props.anchor,
          h(
            'div',
            {
              className:
                'dsh-sc-fbMenu' +
                (props.side === 'top' ? ' dsh-sc-fbMenuTop' : '') +
                (props.align === 'end' ? ' dsh-sc-fbMenuEnd' : ''),
            },
            rows,
          ),
        )
      }

      /** Markdown degrades to its own text. */
      function MarkdownText(props) {
        return props.text
      }

      /** The stock lightbox, minus the focus trap. */
      function ImageLightbox(props) {
        // The kit's lightbox traps focus and closes on Escape; this stand-in
        // only has to not be a cage, so it listens for Escape for as long as it
        // is open.
        React.useEffect(() => {
          var onKey = (event) => {
            if (event.key !== 'Escape') return
            event.stopPropagation()
            props.onClose()
          }
          document.addEventListener('keydown', onKey, true)
          return () => document.removeEventListener('keydown', onKey, true)
        }, [])
        return h(
          'div',
          {
            className: 'dsh-sc-lightbox',
            onClick: props.onClose,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': (props.labels && props.labels.dialog) || '图片预览',
          },
          h('img', { src: props.src, alt: props.alt || '' }),
        )
      }

      /** Activity text without the moving highlight. */
      function TextShimmer(props) {
        return h('span', { className: props.className, 'data-text-shimmer': props.active || undefined }, props.children)
      }

      /** A disclosure row built from the native element. */
      function DisclosureRow(props) {
        return h(
          'div',
          { className: 'dsh-sc-fbDisclosure' + (props.className ? ' ' + props.className : '') },
          h(
            'button',
            { type: 'button', className: 'dsh-sc-fbDisclosureHead', onClick: props.expandable === false ? undefined : props.onToggle },
            props.expandable === false ? null : h('span', { className: 'dsh-sc-fbDisclosureChevron' }, props.open ? '▾' : '▸'),
            props.icon != null ? h('span', { className: 'dsh-sc-fbIcon' }, props.icon) : null,
            h('span', { className: 'dsh-sc-fbDisclosureTitle' }, props.title),
          ),
          props.open === true ? h('div', { className: 'dsh-sc-fbDisclosureBody' }, props.children) : null,
        )
      }

      /** The DeepSeek whale, drawn from the same silhouette the shell exports. */
      function FishLogo(props) {
        var size = props && props.size ? props.size : 24
        var ratio = FISH_LOGO_VIEWBOX.height / FISH_LOGO_VIEWBOX.width
        return h(
          'svg',
          {
            width: size,
            height: Math.round(size * ratio * 100) / 100,
            viewBox: '0 0 ' + FISH_LOGO_VIEWBOX.width + ' ' + FISH_LOGO_VIEWBOX.height,
            'aria-hidden': 'true',
            focusable: 'false',
            className: props && props.className,
          },
          h('path', { d: FISH_LOGO_PATH, fill: 'currentColor' }),
        )
      }

      /**
       * Put text on the clipboard. The shell's own helper when it is there;
       * otherwise the two host APIs in the order they are reliable.
       */
      async function writeClipboard(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          try {
            await navigator.clipboard.writeText(text)
            return true
          } catch {
            return false
          }
        }
        if (typeof document.execCommand !== 'function') return false
        var area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.left = '-9999px'
        document.body.appendChild(area)
        area.select()
        try {
          return document.execCommand('copy')
        } catch {
          return false
        } finally {
          area.remove()
        }
      }

      return {
        usingKit: false,
        missingIcons: [],
        Button: Button,
        Pill: Pill,
        Tooltip: Tooltip,
        Menu: Menu,
        MarkdownText: MarkdownText,
        ImageLightbox: ImageLightbox,
        TextShimmer: TextShimmer,
        DisclosureRow: DisclosureRow,
        FishLogo: FishLogo,
        writeClipboard: writeClipboard,
        icons: icons,
      }
    }

    /**
     * Every glyph this tab renders. A deployment whose kit lacks one still works
     * (the glyph is simply omitted), but the gap is worth surfacing rather than
     * discovering as a blank square.
     */
    var ICON_NAMES = [
      'chat',
      'plus',
      'paperclip',
      'send',
      'stop',
      'list',
      'close',
      'trash',
      'chevronDown',
      'refresh',
      'warning',
      'sparkle',
      'think',
      'check',
      'copy',
      'globe',
      'search',
    ]

    /**
     * The DeepSeek whale, for the fallback kit only.
     *
     * The shell exports the same silhouette as `FishLogo`; a deployment
     * without the kit still greets the reader with the brand mark rather than
     * an empty circle, so the geometry is carried here verbatim.
     */
    var FISH_LOGO_PATH =
      "M22.9168 1.43018C22.6713 1.31018 22.5658 1.53918 22.4223 1.65519C22.3733 1.69269 22.3318 1.74169 22.2903 1.78669C21.9317 2.1697 21.5127 2.42121 20.9657 2.39121C20.1657 2.34621 19.4827 2.59771 18.8787 3.20973C18.7502 2.45521 18.3236 2.0047 17.6746 1.71569C17.3351 1.56568 16.9916 1.41518 16.7536 1.08867C16.5876 0.856163 16.5421 0.597155 16.4591 0.341647C16.4061 0.187643 16.3536 0.0301382 16.1761 0.00363739C15.9836 -0.0263635 15.9081 0.135141 15.8326 0.270145C15.5306 0.822162 15.4136 1.43018 15.4251 2.0462C15.4516 3.43174 16.0366 4.53527 17.1991 5.3203C17.3311 5.4103 17.3651 5.5003 17.3236 5.63181C17.2441 5.90231 17.1501 6.16482 17.0671 6.43533C17.0141 6.60784 16.9351 6.64584 16.7501 6.57033C16.1121 6.30383 15.5611 5.90931 15.074 5.4328C14.2475 4.63328 13.5 3.75075 12.568 3.05973C12.349 2.89822 12.13 2.74822 11.9034 2.60522C10.9524 1.68169 12.028 0.923165 12.277 0.833162C12.5375 0.739159 12.3675 0.41615 11.5259 0.42015C10.6844 0.42365 9.91439 0.705658 8.93286 1.08117C8.78935 1.13767 8.63835 1.17867 8.48384 1.21267C7.59332 1.04367 6.66829 1.00617 5.70226 1.11517C3.88321 1.31768 2.43016 2.1777 1.36213 3.64575C0.0790928 5.4103 -0.222916 7.41536 0.146595 9.50642C0.535106 11.7105 1.66014 13.535 3.38869 14.9616C5.18125 16.4406 7.24581 17.1657 9.60138 17.0266C11.0319 16.9441 12.6245 16.7526 14.421 15.2321C14.874 15.4576 15.3496 15.5476 16.1381 15.6151C16.7456 15.6716 17.3306 15.5851 17.7836 15.4911C18.4931 15.3411 18.4441 14.6841 18.1876 14.5636C16.1081 13.595 16.5646 13.9891 16.1496 13.67C17.2061 12.42 18.8202 10.1979 19.3182 7.17235C19.3672 6.83834 19.4297 6.36783 19.4222 6.09732C19.4182 5.93231 19.4562 5.86831 19.6447 5.84931C20.1657 5.78931 20.6712 5.64681 21.1357 5.3913C22.4833 4.65528 23.0268 3.44624 23.1548 1.9972C23.1738 1.77569 23.1508 1.54668 22.9168 1.43018ZM11.1749 14.4736C9.15936 12.889 8.18184 12.3675 7.77832 12.39C7.40081 12.4125 7.46881 12.8445 7.55182 13.126C7.63882 13.404 7.75182 13.5955 7.91033 13.8396C8.01983 14.0011 8.09533 14.2411 7.80083 14.4216C7.15181 14.8231 6.02327 14.2866 5.97027 14.2601C4.65673 13.4865 3.5587 12.4655 2.78467 11.069C2.03715 9.72493 1.60314 8.28289 1.53164 6.74384C1.51264 6.37233 1.62214 6.24082 1.99215 6.17332C2.47916 6.08332 2.98118 6.06432 3.46769 6.13582C5.52476 6.43633 7.27581 7.35586 8.74385 8.8129C9.58188 9.64243 10.2159 10.634 10.8689 11.6025C11.5634 12.631 12.3105 13.611 13.262 14.4146C13.598 14.6961 13.866 14.9101 14.1225 15.0681C13.349 15.1546 12.058 15.1731 11.1749 14.4746L11.1749 14.4736ZM12.141 8.25988C12.141 8.09488 12.273 7.96338 12.439 7.96338C12.4765 7.96338 12.5105 7.97088 12.541 7.98188C12.5825 7.99688 12.6205 8.01938 12.6505 8.05338C12.7035 8.10588 12.7335 8.18088 12.7335 8.25988C12.7335 8.42489 12.6015 8.55639 12.4355 8.55639C12.2695 8.55639 12.141 8.42489 12.141 8.25988ZM15.1415 9.79893C14.949 9.87793 14.7565 9.94544 14.5715 9.95294C14.2845 9.96794 13.9715 9.85143 13.8015 9.70893C13.5375 9.48742 13.3485 9.36342 13.2695 8.97691C13.2355 8.8119 13.2545 8.55639 13.2845 8.40989C13.3525 8.09438 13.277 7.89187 13.0545 7.70787C12.8735 7.55786 12.643 7.51636 12.39 7.51636C12.2955 7.51636 12.209 7.47486 12.1445 7.44136C12.039 7.38886 11.9519 7.25735 12.035 7.09585C12.0615 7.04335 12.19 6.91584 12.22 6.89334C12.5635 6.69784 12.9595 6.76184 13.326 6.90834C13.6655 7.04735 13.9225 7.30236 14.292 7.66287C14.6695 8.09838 14.7375 8.21838 14.9525 8.54539C15.1225 8.8009 15.277 9.06341 15.3831 9.36392C15.4471 9.55142 15.3641 9.70493 15.1415 9.79893Z"

    /** Native viewBox of {@link FISH_LOGO_PATH}. */
    var FISH_LOGO_VIEWBOX = { width: 23.16, height: 17.04 }

    /** Inline glyphs the fallback kit draws; the real kit supplies its own. */
    var FALLBACK_ICONS = (() => {
      /** Build one 16px glyph from a path. */
      const glyph = (d, options) => (props) => {
        const size = props && props.size ? props.size : 16
        return h(
          'svg',
          { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false', className: props && props.className },
          h('path', Object.assign({ fill: 'currentColor', d: d }, options)),
        )
      }
      return {
        chat: glyph('M2 3.2h12v8.1H7.4L4.2 14v-2.7H2V3.2zm1.4 1.4v5.3h2.4v1.5l1.8-1.5h5V4.6H3.4z'),
        plus: glyph('M7.2 2.4h1.6v4.8h4.8v1.6H8.8v4.8H7.2V8.8H2.4V7.2h4.8V2.4z'),
        paperclip: glyph(
          'M10.5 4.4v5.2a2.5 2.5 0 01-5 0V4.9a1.6 1.6 0 013.2 0v4.7a.7.7 0 01-1.4 0V5.2H6v4.4a1.9 1.9 0 003.8 0V4.9a2.8 2.8 0 00-5.6 0v4.7a4 4 0 008 0V4.4h-1.7z',
        ),
        send: glyph('M8 1.4l6.1 6.1-1.1 1.1L8.8 4.4v10.2H7.2V4.4L3 8.6 1.9 7.5 8 1.4z'),
        stop: glyph('M4 4h8v8H4z', { rx: 1.5 }),
        list: glyph('M2.4 3.4h11.2v1.4H2.4V3.4zm0 3.9h11.2v1.4H2.4V7.3zm0 3.9h11.2v1.4H2.4v-1.4z'),
        close: glyph('M3.5 4.6L4.6 3.5 8 6.9l3.4-3.4 1.1 1.1L9.1 8l3.4 3.4-1.1 1.1L8 9.1l-3.4 3.4-1.1-1.1L6.9 8 3.5 4.6z'),
        trash: glyph('M6.2 2h3.6l.5 1H13v1.4H3V3h2.7l.5-1zM4.2 6h7.6l-.5 8H4.7l-.5-8z'),
        chevronDown: glyph('M8 10.4L3.6 6 4.7 4.9 8 8.2l3.3-3.3L12.4 6 8 10.4z'),
        warning: glyph('M8 1.8l6.2 11.4H1.8L8 1.8zm-.8 4.3v3.6h1.6V6.1H7.2zm0 4.5v1.5h1.6v-1.5H7.2z'),
        sparkle: glyph('M8 1.2l1.5 4.4 4.4 1.5-4.4 1.5L8 13l-1.5-4.4L2.1 7.1l4.4-1.5L8 1.2z'),
        refresh: glyph('M8 2.6a5.4 5.4 0 015.2 4H11.5A3.9 3.9 0 008 4.1V2.6zm-.9 1.7v6.3l2.6-3.1-2.6-3.2zM2.8 9.4h1.7A3.9 3.9 0 008 11.9v1.5a5.4 5.4 0 01-5.2-4z'),
        think: glyph('M6.2 2.6h3.6l.4 1.2 1.2.5 1.2-.4 1.8 3.1-.9.9v1.3l.9.9-1.8 3.1-1.2-.4-1.2.5-.4 1.2H6.2l-.4-1.2-1.2-.5-1.2.4-1.8-3.1.9-.9V7.9l-.9-.9 1.8-3.1 1.2.4 1.2-.5.4-1.2zm1.2 3.6a1.8 1.8 0 100 3.6 1.8 1.8 0 000-3.6z'),
        check: glyph('M6.5 10.2L3.9 7.6 3 8.5l3.5 3.5L13 5.5l-.9-.9-5.6 5.6z'),
        copy: glyph(
          'M5.4 1.6h6.2c.9 0 1.6.7 1.6 1.6v6.2h-1.4V3.2c0-.1-.1-.2-.2-.2H5.4V1.6zM2.8 4.2h6.2c.9 0 1.6.7 1.6 1.6v6.2c0 .9-.7 1.6-1.6 1.6H2.8c-.9 0-1.6-.7-1.6-1.6V5.8c0-.9.7-1.6 1.6-1.6zm0 1.4c-.1 0-.2.1-.2.2v6.2c0 .1.1.2.2.2h6.2c.1 0 .2-.1.2-.2V5.8c0-.1-.1-.2-.2-.2H2.8z',
        ),
        // A globe rather than a magnifier: this is the 联网搜索 chip's own mark
        // on the chat web, where the magnifier names a single query instead.
        globe: (props) => {
          const size = props && props.size ? props.size : 16
          return h(
            'svg',
            {
              width: size,
              height: size,
              viewBox: '0 0 16 16',
              fill: 'none',
              'aria-hidden': 'true',
              focusable: 'false',
              className: props && props.className,
            },
            h('circle', { cx: 8, cy: 8, r: 6.1, stroke: 'currentColor', strokeWidth: 1.2 }),
            h('ellipse', { cx: 8, cy: 8, rx: 2.5, ry: 6.1, stroke: 'currentColor', strokeWidth: 1.2 }),
            h('path', { d: 'M2.2 6h11.6M2.2 10h11.6', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
          )
        },
        // Outline rather than fill: an outlined magnifier is what the shell's
        // own icon set is drawn with.
        search: (props) => {
          const size = props && props.size ? props.size : 16
          return h(
            'svg',
            {
              width: size,
              height: size,
              viewBox: '0 0 16 16',
              fill: 'none',
              'aria-hidden': 'true',
              focusable: 'false',
              className: props && props.className,
            },
            h('circle', { cx: 7.1, cy: 7.1, r: 4.35, stroke: 'currentColor', strokeWidth: 1.2 }),
            h('path', { d: 'M10.4 10.4L14 14', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
          )
        },
        image: glyph('M2 3h12v10H2V3zm1.4 1.4v7.2h9.2V4.4H3.4zm1.2 5.9l1.9-2.3 1.5 1.8 1.2-1.4 1.9 2.3H4.6v-.4zM5.6 5.3a1.1 1.1 0 110 2.2 1.1 1.1 0 010-2.2z'),
      }
    })()

    /**
     * Resolve the component faces this tab renders with: the shell's kit when it
     * is present and carries what the tab uses, its own stand-in otherwise.
     *
     * @param requireFn - the module loader's `require`.
     * @returns `{ usingKit, Button, Pill, Tooltip, Menu, MarkdownText,
     *   ImageLightbox, TextShimmer, DisclosureRow, icons }`.
     */
    function loadUi(requireFn) {
      var kit = null
      try {
        kit = requireFn('@deepseek-ai/dsh-client-ui-primitives')
      } catch {
        kit = null
      }
      // A face may be a plain function, a `forwardRef` object or a `memo`
      // object; only a missing or non-component export means "no kit".
      const isFace = (value) => value !== null && value !== undefined && (typeof value === 'function' || typeof value === 'object')
      if (kit === null || typeof kit !== 'object' || !isFace(kit.Button) || !isFace(kit.Menu) || !isFace(kit.MarkdownText) || !isFace(kit.Tooltip)) {
        return fallbackUi(FALLBACK_ICONS)
      }
      /** One kit icon, or the fallback glyph of the same meaning. */
      const icon = (name, fallbackName) => kit[name] ?? FALLBACK_ICONS[fallbackName ?? ''] ?? null
      const icons = {
        chat: icon('IconNewChatOutlineRegular', 'chat'),
        plus: icon('IconPlusOutlineRegular', 'plus'),
        paperclip: icon('IconPaperclipOutlineRegular', 'paperclip'),
        send: icon('IconPaperPlaneOutlineRegular', 'send'),
        stop: icon('IconStopFillRegular', 'stop'),
        list: icon('IconFlatListOutlineRegular', 'list'),
        close: icon('IconCloseOutlineRegular', 'close'),
        trash: icon('IconTrashOutlineRegular', 'trash'),
        chevronDown: icon('IconChevronDownOutlineRegular', 'chevronDown'),
        refresh: icon('IconRefreshOutlineRegular', 'refresh'),
        warning: icon('IconWarningOutlineRegular', 'warning'),
        sparkle: icon('IconSparkleRegular', 'sparkle'),
        think: icon('IconThinkOutlineRegular', 'think'),
        check: icon('IconCheckOutlineRegular', 'check'),
        copy: icon('IconCopyOutlineRegular', 'copy'),
        // The chat web draws the search chip as a globe; the magnifier stays
        // for the activity line, where it names one query.
        globe: icon('IconGlobeOutlineRegular', 'globe'),
        search: icon('IconSearchOutlineRegular', 'search'),
      }
      return {
        usingKit: true,
        missingIcons: ICON_NAMES.filter((name) => typeof icons[name] !== 'function'),
        icons: icons,
        Button: kit.Button,
        Pill: kit.Pill,
        Tooltip: kit.Tooltip,
        Menu: kit.Menu,
        MarkdownText: kit.MarkdownText,
        ImageLightbox: typeof kit.ImageLightbox === 'function' ? kit.ImageLightbox : fallbackUi(FALLBACK_ICONS).ImageLightbox,
        TextShimmer: typeof kit.TextShimmer === 'function' ? kit.TextShimmer : fallbackUi(FALLBACK_ICONS).TextShimmer,
        DisclosureRow: typeof kit.DisclosureRow === 'function' ? kit.DisclosureRow : fallbackUi(FALLBACK_ICONS).DisclosureRow,
        // The whale over the greeting and the clipboard the copy action writes
        // through are the shell's own, so the mark and the write path match the
        // rest of the application instead of being re-drawn here.
        FishLogo: isFace(kit.FishLogo) ? kit.FishLogo : fallbackUi(FALLBACK_ICONS).FishLogo,
        writeClipboard: typeof kit.writeClipboard === 'function' ? kit.writeClipboard : fallbackUi(FALLBACK_ICONS).writeClipboard,
      }
    }

    /** The kit this page renders with. */
    var ui = loadUi(require)
    // ── tiny observable store ───────────────────────────────────────────────
    //
    // One state object per tab id, because the body and the sidebar chip are two
    // separately mounted React trees that must agree on the title.

    /** @type {Map<string, TabState>} */
    var states = new Map()

    /**
     * How many copies of one tab's body are mounted right now.
     *
     * The shell keeps a non-current session's sidebar mounted under
     * `display: none`, so the same tab id can have two bodies alive at once,
     * sharing one `TabState`. The mount side effects (load the transcript,
     * watch for a stale catalog) belong to the tab, not to the instance: the
     * first mount starts them and the last unmount tears them down.
     *
     * @type {Map<string, { count: number }>}
     */
    var mounts = new Map()

    /** The `visibilitychange` handler attached per tab, so it can be removed. */
    var catalogWatches = new Map()

    /** The catalog read in flight per tab, so two callers share one request. */
    var catalogRequests = new Map()

    /**
     * The turn currently streaming per tab.
     *
     * A turn belongs to the tab until it settles: changing conversations or
     * closing the tab aborts it (host call and local reader alike), and a late
     * event from an abandoned turn must not write to the shared state.
     *
     * @type {Map<string, { epoch: number, controller: AbortController, runId: string, conversationId: string, assistantId: string, stopRequested: boolean }>}
     */
    var activeStreams = new Map()

    /** Source of optimistic message ids; two sends in one millisecond differ. */
    var localSeq = 0

    /**
     * Hand the page's watcher bookkeeping from the module copy this one
     * replaces.
     *
     * A client-plugin reload swaps this module while the page keeps running.
     * The previous copy's `visibilitychange` handler is attached to `document`,
     * not to React, so it would outlive its component and keep answering from
     * a dead closure. Each copy installs one page-level teardown hook, and the
     * next copy runs it before registering its own watchers.
     */
    var PAGE_CLEANUP_KEY = 'dsh-sidebar-chat:page-cleanup'
    try {
      if (typeof window[PAGE_CLEANUP_KEY] === 'function') {
        window[PAGE_CLEANUP_KEY]()
      }
    } catch {
      // A page that refuses the property still works; it only loses the swap.
    }
    /** Detach this copy's page-level listeners. */
    function disposePageWatchers() {
      for (const entry of Array.from(catalogWatches.values())) entry.dispose()
      catalogWatches.clear()
    }
    try {
      window[PAGE_CLEANUP_KEY] = disposePageWatchers
    } catch {
      // See above.
    }

    /**
     * The observable state of one chat tab.
     * @param id - the tab id it belongs to.
     */
    function TabState(id) {
      this.id = id
      this.listeners = new Set()
      this.value = {
        status: 'loading',
        error: '',
        notice: '',
        conversations: [],
        conversation: null,
        catalog: null,
        catalogError: '',
        provider: '',
        model: '',
        reasoningEffort: '',
        // 联网 defaults to on: the toggle exists to turn it OFF for a question
        // that clearly does not need the web.
        searchOn: true,
        catalogSearch: false,
        // Whether the cached catalog has already been re-read once because it
        // reported no search capability (see `ensureCatalog`).
        catalogChecked: false,
        // Ownership counters. A turn and a conversation-open both outlive the
        // render that started them; each continuation carries the number it
        // began with and writes shared state only while it still matches, so a
        // late response cannot pull the tab back to a transcript the reader
        // already left.
        turnEpoch: 0,
        openEpoch: 0,
        draft: '',
        pending: [],
        uploading: 0,
        streaming: false,
        runId: '',
        menu: '',
        atBottom: true,
      }
    }

    /** Read the current snapshot. */
    TabState.prototype.get = function get() {
      return this.value
    }

    /** Subscribe one listener; returns the unsubscribe function. */
    TabState.prototype.subscribe = function subscribe(listener) {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }

    /** Merge a patch into the state and notify every listener. */
    TabState.prototype.set = function set(patch) {
      this.value = Object.assign({}, this.value, patch)
      for (const listener of Array.from(this.listeners)) listener()
    }

    /**
     * The state of one tab, created on first use.
     * @param id - the tab id.
     * @returns the tab's state object.
     */
    function stateOf(id) {
      var key = typeof id === 'string' && id.length > 0 ? id : 'default'
      var found = states.get(key)
      if (found === undefined) {
        found = new TabState(key)
        states.set(key, found)
      }
      return found
    }

    /**
     * React binding for one tab's state.
     * @param state - the tab state.
     * @returns the current state value, re-rendering on change.
     */
    function useTabState(state) {
      return React.useSyncExternalStore(
        React.useCallback((listener) => state.subscribe(listener), [state]),
        React.useCallback(() => state.get(), [state]),
      )
    }

    // ── host API ────────────────────────────────────────────────────────────

    /** Absolute URL of one host route. */
    function apiUrl(path) {
      return window.location.origin + ROUTE + path
    }

    /**
     * Call one host route and decode its JSON envelope.
     * @param path - route path below the prefix.
     * @param options - fetch options.
     * @returns the decoded body.
     * @throws when the transport or the envelope failed.
     */
    async function api(path, options) {
      var response = await fetch(apiUrl(path), options)
      var text = await response.text()
      var parsed
      try {
        parsed = text.length > 0 ? JSON.parse(text) : {}
      } catch {
        throw new Error('服务端返回了非 JSON 内容：' + text.slice(0, 200))
      }
      if (!response.ok || parsed.ok === false) {
        throw new Error(parsed.error || '请求失败（HTTP ' + response.status + '）')
      }
      return parsed
    }

    /** Read the model catalog. */
    function fetchCatalog() {
      return api('/models')
    }

    /** Read every conversation summary. */
    function fetchConversations() {
      return api('/conversations')
    }

    /** Read one full transcript. */
    function fetchConversation(id) {
      return api('/conversations/' + encodeURIComponent(id))
    }

    /** Create one conversation. */
    function createConversation(body) {
      return api('/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
    }

    /** Update one conversation. */
    function patchConversation(id, body) {
      return api('/conversations/' + encodeURIComponent(id), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
    }

    /** Delete one conversation. */
    function deleteConversation(id) {
      return api('/conversations/' + encodeURIComponent(id), { method: 'DELETE' })
    }

    /** Abort the turn currently streaming on the host. */
    function stopRun(runId) {
      return api('/stop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId: runId }),
      })
    }

    /** Natural pixel size of a picked image, for the transcript's metadata. */
    function imageSize(file) {
      return new Promise((resolve) => {
        var url = URL.createObjectURL(file)
        var settled = false
        var timer = null
        /** Resolve once, with or without dimensions. */
        var settle = (size) => {
          if (settled) return
          settled = true
          if (timer !== null) clearTimeout(timer)
          URL.revokeObjectURL(url)
          resolve(size)
        }
        var image = new Image()
        image.onload = () => settle({ width: image.naturalWidth, height: image.naturalHeight })
        image.onerror = () => settle({})
        // A decoder that never fires either callback must not wedge the
        // composer: dimensions are metadata, the upload can proceed without.
        timer = setTimeout(() => settle({}), IMAGE_SIZE_TIMEOUT_MS)
        image.src = url
      })
    }

    /**
     * Upload one image into the host's temp directory.
     * @param file - the picked or pasted image.
     * @returns the stored attachment record.
     */
    async function uploadAttachment(file) {
      var size = await imageSize(file)
      var query = [
        'name=' + encodeURIComponent(file.name || 'pasted-image'),
        size.width ? 'width=' + size.width : '',
        size.height ? 'height=' + size.height : '',
      ]
        .filter(Boolean)
        .join('&')
      var controller = typeof AbortController === 'function' ? new AbortController() : null
      var timer = controller === null ? null : setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS)
      try {
        var result = await api('/attachments?' + query, {
          method: 'POST',
          headers: { 'content-type': file.type || 'application/octet-stream' },
          body: file,
          ...(controller === null ? {} : { signal: controller.signal }),
        })
        return result.attachment
      } catch (error) {
        if (error && error.name === 'AbortError') throw new Error('图片上传超时，请重试')
        throw error
      } finally {
        if (timer !== null) clearTimeout(timer)
      }
    }

    // ── attachment bytes back into the tab ──────────────────────────────────

    /** Object URLs already fetched, so a transcript re-render does not refetch. */
    var blobUrls = new Map()

    /** Load one attachment's bytes once and hand back a blob URL. */
    function loadAttachmentUrl(id) {
      if (blobUrls.has(id)) return blobUrls.get(id)
      var pending = fetch(apiUrl('/attachments/' + encodeURIComponent(id)))
        .then((response) => {
          if (!response.ok) throw new Error('附件已不可用（HTTP ' + response.status + '）')
          return response.blob()
        })
        .then((blob) => URL.createObjectURL(blob))
        .catch((error) => {
          blobUrls.delete(id)
          throw error
        })
      blobUrls.set(id, pending)
      return pending
    }

    // ── server-sent events ──────────────────────────────────────────────────

    /**
     * POST one turn and consume its event stream.
     * @param body - the turn request.
     * @param onEvent - called once per decoded event.
     * @param signal - aborts the request.
     */
    async function streamTurn(body, onEvent, signal) {
      var response = await fetch(apiUrl('/chat'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal,
      })
      if (!response.ok) {
        var text = await response.text()
        var message = text
        try {
          message = JSON.parse(text).error || text
        } catch {
          // A non-JSON error body is shown verbatim.
        }
        throw new Error(message || 'HTTP ' + response.status)
      }
      if (response.body === null) throw new Error('服务端没有返回事件流')

      var reader = response.body.getReader()
      var decoder = new TextDecoder()
      var buffer = ''
      /**
       * Dispatch every complete frame currently in `buffer`.
       *
       * Frames end at a blank line. Line endings are normalized first, because
       * an intermediary that rewrites `\n` to `\r\n` must not turn the stream
       * into one that never yields an event; a lone `\r` inside a frame is
       * harmless either way.
       */
      var dispatch = () => {
        buffer = buffer.replace(/\r\n/g, '\n')
        var boundary
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          var frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          for (const line of frame.split('\n')) {
            if (line.slice(0, 5) !== 'data:') continue
            var payload = line.slice(5).trim()
            if (payload.length === 0) continue
            try {
              onEvent(JSON.parse(payload))
            } catch {
              // A malformed frame is skipped; the stream itself stays usable.
            }
          }
        }
      }
      while (true) {
        var chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        dispatch()
      }
      // The decoder may hold a partial multi-byte character, and a server that
      // closes without the final blank line still meant the last frame: flush
      // both before giving up on the stream.
      buffer += decoder.decode()
      if (buffer.replace(/\r\n/g, '\n').trim().length > 0) buffer += '\n\n'
      dispatch()
    }

    // ── turn orchestration ──────────────────────────────────────────────────

    /** The model selection a new conversation should start from. */
    function rememberedSelection() {
      try {
        var raw = window.localStorage.getItem(LAST_MODEL_KEY)
        if (raw === null) return null
        var parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }

    /** Remember a selection for the next new conversation. */
    function rememberSelection(selection) {
      try {
        window.localStorage.setItem(LAST_MODEL_KEY, JSON.stringify(selection))
      } catch {
        // A browser that refuses storage simply loses the preference.
      }
    }

    /** The conversation id this tab was last showing. */
    function rememberedConversation() {
      try {
        return window.localStorage.getItem(LAST_CONVERSATION_KEY) || ''
      } catch {
        return ''
      }
    }

    /** Remember the conversation this tab is showing. */
    function rememberConversation(id) {
      try {
        if (id) window.localStorage.setItem(LAST_CONVERSATION_KEY, id)
        else window.localStorage.removeItem(LAST_CONVERSATION_KEY)
      } catch {
        // See above: storage is a preference, not a requirement.
      }
    }

    /**
     * Begin one "open a conversation" action.
     *
     * The reader can click through the conversation menu faster than the host
     * answers, so every open carries a number; an older response that lands
     * late sees that it no longer owns the tab and drops itself instead of
     * overwriting the conversation the reader actually picked.
     *
     * @param state - the tab state.
     * @returns this open's generation.
     */
    function beginOpen(state) {
      var epoch = (state.get().openEpoch || 0) + 1
      state.set({ openEpoch: epoch })
      return epoch
    }

    /** Whether one open generation still owns the tab. */
    function isOpenCurrent(state, epoch) {
      return state.get().openEpoch === epoch
    }

    /**
     * Attach the tab to a conversation: load it and adopt its routing.
     *
     * The transcript and the catalog are independent resources. A failing
     * catalog costs the model picker (and sending, which needs a model), not
     * the history: the tab still lists and opens what the host stored, and a
     * later successful catalog read revives the model controls.
     *
     * @param state - the tab state.
     * @param id - conversation id, or empty for "create one".
     */
    async function openConversation(state, id) {
      // Pointing the tab somewhere else gives up the turn that was streaming
      // here: its late events would otherwise land in the new transcript.
      abandonTurn(state)
      var epoch = beginOpen(state)
      state.set({ status: 'loading', error: '' })
      try {
        var catalog = null
        var catalogError = ''
        try {
          catalog = await ensureCatalog(state)
        } catch (error) {
          catalogError = String((error && error.message) || error)
        }
        if (!isOpenCurrent(state, epoch)) return
        var summaries = (await fetchConversations()).conversations || []
        if (!isOpenCurrent(state, epoch)) return
        var target = id
        // An empty or stale id means "whatever this tab was last showing" —
        // resuming, not creating. Starting a new conversation is its own
        // action (`startConversation`), because "nothing to resume" and "the
        // user asked for a new one" are different intents.
        if (target === '' || !summaries.some((row) => row.id === target)) {
          target = summaries.length > 0 ? summaries[0].id : ''
        }
        if (target === '') {
          if (catalog === null) {
            state.set({
              status: 'error',
              error: '模型目录暂时不可用，无法新建会话：' + catalogError,
            })
            return
          }
          await startConversation(state, catalog, epoch)
          return
        }
        var loaded = await fetchConversation(target)
        if (!isOpenCurrent(state, epoch)) return
        rememberConversation(target)
        state.set({
          status: 'ready',
          conversations: summaries,
          conversation: loaded.conversation,
          provider: loaded.conversation.provider,
          model: loaded.conversation.model,
          reasoningEffort: loaded.conversation.reasoningEffort,
          searchOn: loaded.conversation.search !== false,
          catalogError: catalogError,
          atBottom: true,
        })
      } catch (error) {
        if (!isOpenCurrent(state, epoch)) return
        state.set({ status: 'error', error: String((error && error.message) || error) })
      }
    }

    /**
     * Read the model catalog once per tab, caching it on the tab's state.
     *
     * A cached catalog that reported no search capability is re-read once per
     * tab rather than trusted: `search` is answered by the host half at request
     * time from whichever web provider is mounted, so a tab left open across a
     * plugin reload/rescan can hold a catalog fetched moments before the web
     * service existed. Caching that answer disables the 联网 chip for the life
     * of the page — the only recovery a reader has is a manual refresh, which is
     * exactly the trap this avoids.
     *
     * Concurrent callers share one request: the tab can be mounted twice, and a
     * `visibilitychange` can race the mount, without doubling the traffic.
     * `catalogChecked` only turns true after a successful read, so a transient
     * failure does not burn the one re-read this tab is allowed.
     *
     * @param state - the tab state.
     * @returns the catalog.
     */
    async function ensureCatalog(state) {
      var snapshot = state.get()
      var catalog = snapshot.catalog
      if (catalog !== null && (catalog.search === true || snapshot.catalogChecked === true)) return catalog
      var inFlight = catalogRequests.get(state.id)
      if (inFlight !== undefined) return inFlight
      var request = fetchCatalog()
        .then((value) => {
          catalogRequests.delete(state.id)
          state.set({
            catalog: value,
            catalogError: '',
            catalogSearch: value.search === true,
            catalogChecked: true,
          })
          return value
        })
        .catch((error) => {
          catalogRequests.delete(state.id)
          // Keep whatever catalog a previous read produced — a failed refresh
          // should not blank the picker — but record the failure for the card.
          state.set({ catalogError: String((error && error.message) || error) })
          throw error
        })
      catalogRequests.set(state.id, request)
      return request
    }

    /**
     * Re-ask the model catalog when the reader returns to the page.
     *
     * The page can outlive the answer it holds. A tab opened while the profile
     * was still being scanned can carry `search: false` from a moment when no web
     * provider was mounted yet, and that answer greys the 联网 chip out for good.
     * Coming back to the page is the natural moment to notice the host changed,
     * so the chip is usable again without a reload and without losing the
     * conversation.
     *
     * One watcher per tab, not per mounted copy: the shell can keep two bodies
     * alive at once, and a listener registered per mount would double every
     * re-read (and outlive the module across a client-plugin reload).
     *
     * @param state - the tab state.
     * @returns a dispose function; attaching when a watcher already exists
     *   returns the existing one's dispose without registering a second.
     */
    function attachCatalogWatch(state) {
      if (typeof document.addEventListener !== 'function') return function () {}
      var existing = catalogWatches.get(state.id)
      if (existing !== undefined) return existing.dispose
      var onVisible = () => {
        if (document.hidden === true) return
        if (state.get().catalogSearch === true) return
        // A fresh visit re-opens the question, so the one-shot re-read is armed
        // again even if the previous answer said there was nothing to find.
        state.set({ catalogChecked: false })
        ensureCatalog(state)
          .then(() => {
            // A tab that started while the host was still coming up can be
            // stuck on that first failure; a working catalog now is the cue
            // that the rest of the host is ready too.
            var current = state.get()
            if (current.status === 'error' && current.conversation === null) {
              openConversation(state, rememberedConversation()).catch(() => {
                // The retry records its own failure on the tab.
              })
            }
          })
          .catch(() => {
            // A probe that fails changes nothing; the next visit tries again.
          })
      }
      document.addEventListener('visibilitychange', onVisible)
      var entry = {
        dispose: () => {
          if (typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onVisible)
          }
          if (catalogWatches.get(state.id) === entry) catalogWatches.delete(state.id)
        },
      }
      catalogWatches.set(state.id, entry)
      return entry.dispose
    }

    /**
     * First mount of one tab's body: start the tab's page-level side effects.
     *
     * The shell keeps a copy of the sidebar for every session and hides the
     * non-current ones with `display: none` instead of unmounting them, so two
     * bodies of the same tab can be alive at once and share one state. The
     * transcript load and the catalog watcher belong to the tab, not to the
     * instance: the first mount starts them, a second mount only counts itself
     * in, and the last unmount tears them down.
     *
     * @param state - the tab state.
     */
    function mountTab(state) {
      var entry = mounts.get(state.id)
      if (entry !== undefined) {
        entry.count += 1
        return
      }
      mounts.set(state.id, { count: 1 })
      attachCatalogWatch(state)
      openConversation(state, rememberedConversation()).catch(() => {
        // `openConversation` records its own failure on the tab.
      })
    }

    /** Last unmount of one tab's body: stop the watcher and any live turn. */
    function unmountTab(state) {
      var entry = mounts.get(state.id)
      if (entry === undefined) return
      entry.count -= 1
      if (entry.count > 0) return
      mounts.delete(state.id)
      var watch = catalogWatches.get(state.id)
      if (watch !== undefined) watch.dispose()
      abandonTurn(state)
      // The transcript (and the draft) stay on the state on purpose: reopening
      // the tab in the same page shows them again, which is what a reader who
      // closed the pane by accident expects.
    }

    /**
     * Which model a brand-new conversation should start from: whatever the tab
     * has selected now, else the remembered/default choice.
     *
     * 联网 is on for every new conversation, full stop. Turning it off belongs
     * to the question being asked, not to the person: once the off state
     * survived into the next conversation (it used to), every later one
     * inherited it, and an answer reading "这个窗口没有联网能力" looked like a
     * missing capability rather than a switched-off toggle. The stored off
     * state on older conversations is left alone — those turns really were
     * answered without the web — so reopening one shows the chip that
     * conversation records.
     *
     * @param state - the tab state.
     * @param catalog - the model catalog, or null when it could not be read.
     * @returns the selection to create with.
     */
    function selectionForNewConversation(state, catalog) {
      var snapshot = state.get()
      var selection =
        snapshot.provider && snapshot.model
          ? { provider: snapshot.provider, model: snapshot.model, reasoningEffort: snapshot.reasoningEffort }
          : defaultSelection(state, catalog)
      return Object.assign({}, selection, { search: true })
    }

    /**
     * Create a conversation and make it the tab's own.
     *
     * The composer is emptied with it: a draft and its uploaded previews belong
     * to the conversation they were typed in, not to the new one.
     *
     * @param state - the tab state.
     * @param catalog - the model catalog, or null when it could not be read.
     * @param epoch - the open generation this creation belongs to, when called
     *   from an open; a newer open makes this one drop its result.
     * @returns the created conversation.
     */
    async function startConversation(state, catalog, epoch) {
      if (epoch !== undefined && !isOpenCurrent(state, epoch)) return null
      var pending = state.get().pending
      var created = await createConversation(selectionForNewConversation(state, catalog))
      var summaries = (await fetchConversations()).conversations || []
      if (epoch !== undefined && !isOpenCurrent(state, epoch)) return created.conversation
      rememberConversation(created.conversation.id)
      for (const item of pending) releasePreview(item)
      state.set({
        status: 'ready',
        conversations: summaries.length > 0 ? summaries : [summaryRow(created.conversation)],
        conversation: created.conversation,
        provider: created.conversation.provider,
        model: created.conversation.model,
        reasoningEffort: created.conversation.reasoningEffort,
        searchOn: created.conversation.search !== false,
        draft: '',
        pending: [],
        error: '',
        notice: '',
        menu: '',
        atBottom: true,
      })
      return created.conversation
    }

    /**
     * Start a brand-new conversation, whatever the tab was showing.
     * @param state - the tab state.
     */
    async function newConversation(state) {
      abandonTurn(state)
      var epoch = beginOpen(state)
      state.set({ status: 'loading', error: '', menu: '' })
      try {
        var catalog = await ensureCatalog(state)
        if (!isOpenCurrent(state, epoch)) return
        await startConversation(state, catalog, epoch)
      } catch (error) {
        if (!isOpenCurrent(state, epoch)) return
        state.set({ status: 'error', error: String((error && error.message) || error) })
      }
    }

    /**
     * Give up the turn currently streaming on one tab.
     *
     * Bumping the turn epoch is what makes the abandonment real: every
     * continuation of that turn (an SSE event, a catch, the final transcript
     * re-read) compares against it before writing, so a late response cannot
     * pull the tab back to a conversation the reader already left.
     *
     * @param state - the tab state.
     */
    function abandonTurn(state) {
      var run = activeStreams.get(state.id)
      if (run === undefined && state.get().streaming !== true) return
      activeStreams.delete(state.id)
      state.set({ turnEpoch: (state.get().turnEpoch || 0) + 1, streaming: false, runId: '' })
      if (run === undefined) return
      if (run.runId !== '') stopRun(run.runId).catch(() => {})
      try {
        run.controller.abort()
      } catch {
        // Already aborted.
      }
    }

    /**
     * Ask the host to stop the turn currently streaming on one tab.
     *
     * The turn keeps its epoch: the host commits the partial answer and closes
     * the stream, and the `finally` still re-reads that settled transcript. If
     * the reader presses stop before the `start` event supplied a run id, the
     * request is remembered on the run and sent the moment the id arrives.
     *
     * @param state - the tab state.
     */
    function requestStop(state) {
      var run = activeStreams.get(state.id)
      if (run !== undefined) {
        run.stopRequested = true
        if (run.runId !== '') stopRun(run.runId).catch(() => {})
        markAssistant(state, run.assistantId, () => ({ status: 'aborted' }))
      }
      state.set({ streaming: false, runId: '' })
    }

    /**
     * Patch one transcript row in place, when it is still in the transcript.
     * @param state - the tab state.
     * @param id - the message id to patch.
     * @param patch - builds the fields to merge into that message.
     */
    function markAssistant(state, id, patch) {
      var current = state.get().conversation
      if (current === null) return
      var messages = current.messages.slice()
      var changed = false
      for (var index = messages.length - 1; index >= 0; index -= 1) {
        if (messages[index].id !== id) continue
        messages[index] = Object.assign({}, messages[index], patch(messages[index]))
        changed = true
        break
      }
      if (changed) state.set({ conversation: Object.assign({}, current, { messages: messages }) })
    }

    /**
     * Release one pending attachment's local preview URL.
     * @param item - a pending attachment record.
     */
    function releasePreview(item) {
      if (item && typeof item.previewUrl === 'string' && item.previewUrl.length > 0 && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(item.previewUrl)
      }
    }

    /**
     * Fold one tool event into a message's activity list.
     * @param rows - the rows so far, or undefined.
     * @param event - a `start` / `done` / `error` event for one call.
     * @returns the updated rows.
     */
    function upsertToolRow(rows, event) {
      var list = Array.isArray(rows) ? rows.slice() : []
      var at = -1
      for (var index = 0; index < list.length; index += 1) {
        if (list[index].id === event.id) at = index
      }
      var row = {
        id: event.id,
        name: event.name,
        queries: event.queries || [],
        status: event.phase === 'start' ? 'running' : event.phase,
        at: at >= 0 ? list[at].at : Date.now(),
        sources: event.sources === undefined ? (at >= 0 ? list[at].sources : undefined) : event.sources,
        message: event.message === undefined ? (at >= 0 ? list[at].message : undefined) : event.message,
      }
      if (at < 0) return list.concat([row])
      list[at] = row
      return list
    }

    /** A conversation's summary row, as the host would compute it. */
    function summaryRow(conversation) {
      return {
        id: conversation.id,
        title: conversation.title,
        updatedAt: conversation.updatedAt,
        createdAt: conversation.createdAt,
        provider: conversation.provider,
        model: conversation.model,
        messageCount: (conversation.messages || []).length,
        preview: '',
      }
    }

    /** The selection a fresh conversation should use. */
    function defaultSelection(state, catalog) {
      var remembered = rememberedSelection()
      if (remembered && remembered.provider && remembered.model) return remembered
      var fallback = (catalog && catalog.default) || {}
      if (fallback.provider && fallback.model) return fallback
      var groups = (catalog && catalog.groups) || []
      var first = groups.length > 0 && groups[0].models.length > 0 ? { provider: groups[0].id, model: groups[0].models[0].id } : null
      return first || { provider: '', model: '', reasoningEffort: '' }
    }

    /** The catalog entry behind one provider/model pair. */
    function modelEntry(catalog, provider, model) {
      var groups = (catalog && catalog.groups) || []
      for (const group of groups) {
        if (group.id !== provider) continue
        for (const entry of group.models) {
          if (entry.id === model) return entry
        }
      }
      return null
    }

    /** Human-readable provider name. */
    function providerName(catalog, provider) {
      var groups = (catalog && catalog.groups) || []
      for (const group of groups) {
        if (group.id === provider) return group.name
      }
      return provider || '未选择供应商'
    }

    /**
     * Send the current draft.
     *
     * The turn belongs to this tab from the moment Enter lands until the turn
     * settles. Every asynchronous continuation below compares its epoch (and
     * sometimes the conversation it started in) against the tab's current one
     * before writing shared state: a reader who switches conversations, starts
     * a new one, or closes the pane must not be pulled back by a response that
     * was already in flight.
     *
     * @param state - the tab state.
     */
    async function sendDraft(state) {
      var snapshot = state.get()
      // A turn is one at a time; an image still uploading is part of the
      // message the reader is writing, so the message is not ready yet either.
      if (snapshot.streaming || snapshot.uploading > 0) return
      var text = snapshot.draft
      var attachments = snapshot.pending
      if (text.trim().length === 0 && attachments.length === 0) return
      var conversation = snapshot.conversation
      if (conversation === null) {
        state.set({ error: '会话还没有准备好，请稍后再试或新建一个会话。' })
        return
      }
      // During an open the tab still shows the previous transcript; a send
      // landing now would be answered into a conversation about to be replaced.
      if (snapshot.status !== 'ready') return
      if (snapshot.provider === '' || snapshot.model === '') {
        state.set({ error: '请先选择一个模型', menu: 'models' })
        return
      }

      localSeq += 1
      var now = Date.now()
      // Show the turn immediately; the host's `start` event names the stored
      // rows and the transcript re-read at the end replaces these.
      var optimistic = {
        id: 'local-' + localSeq + '-' + now,
        role: 'user',
        text: text,
        attachments: attachments.map((item) => ({
          id: item.id,
          name: item.name,
          mediaType: item.mediaType,
          bytes: item.bytes,
          previewUrl: item.previewUrl,
        })),
        at: now,
      }
      var assistant = {
        id: 'local-assistant-' + localSeq + '-' + now,
        role: 'assistant',
        text: '',
        reasoning: '',
        status: 'streaming',
        provider: snapshot.provider,
        model: snapshot.model,
        at: now,
      }
      var epoch = (snapshot.turnEpoch || 0) + 1
      var controller = new AbortController()
      var run = {
        epoch: epoch,
        controller: controller,
        runId: '',
        conversationId: conversation.id,
        assistantId: assistant.id,
        stopRequested: false,
      }
      activeStreams.set(state.id, run)
      state.set({
        turnEpoch: epoch,
        draft: '',
        pending: [],
        error: '',
        notice: '',
        streaming: true,
        conversation: Object.assign({}, conversation, {
          provider: snapshot.provider,
          model: snapshot.model,
          messages: conversation.messages.concat([optimistic, assistant]),
        }),
      })

      /** Whether this turn still owns the tab. */
      var isCurrent = () => state.get().turnEpoch === epoch
      // Thinking time is measured here rather than read from the stream: the
      // provider reports no timings, and the header the chat web shows
      // ("已思考（用时 N 秒）") is about how long the trace took to arrive.
      var reasoningFrom = 0
      var reasoningTo = 0
      // The turn's own stopwatch, for the tally line under the answer. The host
      // measures the same span and stores it, and its number replaces this one
      // when the settled transcript is re-read at the end of `sendDraft`; this
      // only keeps the line honest if that re-read fails.
      var turnFrom = Date.now()
      /** Append a delta to the streaming assistant row. */
      var patchStreaming = (patch) => {
        if (!isCurrent()) return
        markAssistant(state, assistant.id, patch)
      }

      try {
        await streamTurn(
          {
            conversationId: conversation.id,
            text: text,
            attachmentIds: attachments.map((item) => item.id),
            provider: snapshot.provider,
            model: snapshot.model,
            reasoningEffort: snapshot.reasoningEffort,
            search: snapshot.searchOn !== false,
          },
          (event) => {
            if (!isCurrent()) return
            if (event.runId) run.runId = event.runId
            if (event.type === 'start') {
              state.set({ runId: event.runId })
              // A stop pressed between Enter and the first event had no run id
              // to name; the stream has just supplied one.
              if (run.stopRequested) {
                stopRun(event.runId).catch(() => {})
                markAssistant(state, assistant.id, () => ({ status: 'aborted' }))
              }
              return
            }
            if (event.type === 'notice') {
              state.set({ notice: event.message })
              return
            }
            if (event.type === 'delta') {
              patchStreaming((message) => ({ text: message.text + event.text }))
              return
            }
            if (event.type === 'reasoning') {
              var at = Date.now()
              if (reasoningFrom === 0) reasoningFrom = at
              reasoningTo = at
              patchStreaming((message) => ({
                reasoning: message.reasoning + event.text,
                // A single delta still took measurable time; report one tick
                // rather than the "用时 0 秒" a zero span would print.
                reasoningMs: Math.max(1, reasoningTo - reasoningFrom),
              }))
              return
            }
            if (event.type === 'usage') {
              patchStreaming(() => ({ usage: event.usage }))
              return
            }
            if (event.type === 'tool') {
              patchStreaming((message) => ({ tools: upsertToolRow(message.tools, event) }))
              return
            }
            if (event.type === 'error') {
              patchStreaming(() => ({
                status: event.code === 'ABORTED' ? 'aborted' : 'error',
                durationMs: Date.now() - turnFrom,
                error: { code: event.code, message: event.message },
              }))
              // A stop the reader asked for is not an error to announce; the
              // transcript already says 已停止 under the partial answer.
              state.set(event.code === 'ABORTED' ? { streaming: false } : { error: event.message, streaming: false })
              return
            }
            if (event.type === 'done') {
              patchStreaming(() => ({ status: 'done', durationMs: Date.now() - turnFrom }))
              state.set({ streaming: false })
            }
          },
          controller.signal,
        )
      } catch (error) {
        if (isCurrent()) {
          var aborted = error && error.name === 'AbortError'
          // The conversation can disappear between typing and sending — deleted
          // from another pane, or swept by a cleanup. Landing the tab on a fresh
          // conversation, with the words still in the box, beats a dead end.
          var vanished = !aborted && /会话不存在/.test(String((error && error.message) || error))
          if (vanished) {
            try {
              var restartCatalog = await ensureCatalog(state)
              if (isCurrent()) {
                // The restore belongs to the generation the reader was on; a
                // conversation switch while the catalog was loading must not be
                // overwritten by the recovery's new conversation.
                await startConversation(state, restartCatalog, state.get().openEpoch)
                if (isCurrent()) {
                  state.set({ draft: text, error: '这个会话已经不存在了，已为你新建一个会话，请重新发送。' })
                }
              }
            } catch (restartError) {
              if (isCurrent()) {
                state.set({ error: '发送失败：' + String((restartError && restartError.message) || restartError) })
              }
            }
          } else {
            patchStreaming(() => ({
              status: aborted ? 'aborted' : 'error',
              durationMs: Date.now() - turnFrom,
              error: { code: aborted ? 'ABORTED' : 'NETWORK', message: String((error && error.message) || error) },
            }))
            if (!aborted) state.set({ error: '发送失败：' + String((error && error.message) || error) })
          }
        }
      } finally {
        if (activeStreams.get(state.id) === run) activeStreams.delete(state.id)
        if (isCurrent()) {
          state.set({ streaming: false, runId: '' })
          // The host owns the transcript, so the tab re-reads it once the turn
          // is committed: titles, attachment faults, and message ids then match
          // what a reload would show, instead of the optimistic rows above.
          var refreshed = false
          try {
            var settled = await fetchConversation(conversation.id)
            if (isCurrent()) {
              state.set({ conversation: settled.conversation })
              refreshed = true
            }
          } catch {
            // Keeping the streamed rows (and their preview URLs) beats blanking
            // the transcript.
          }
          // The stored attachments are served from the host's temp store now,
          // so the local object URLs this turn borrowed can go — unless the
          // turn was abandoned mid-read, in which case the `else` branch below
          // still owes them a release and this flag keeps that from doubling.
          if (refreshed || !isCurrent()) {
            for (const item of attachments) releasePreview(item)
          }
          try {
            var listed = await fetchConversations()
            if (isCurrent()) state.set({ conversations: listed.conversations || [] })
          } catch {
            // A failed list refresh leaves the previous rows in place.
          }
        } else {
          // The reader left this turn behind: its optimistic rows are gone with
          // the conversation, so only this turn's own preview URLs are released.
          for (const item of attachments) releasePreview(item)
        }
      }
    }


    // ── styles ──────────────────────────────────────────────────────────────
    //
    // Everything here is expressed in the application's own design tokens, so
    // the tab follows the theme (light/dark) and the font-size preference the
    // way the rest of the shell does. Class names are this plugin's own; the
    // kit's components bring their own stylesheet.

    /**
     * Inject this plugin's stylesheet once per page, refreshing it when a
     * previous version already injected one.
     */
    function ensureStyles() {
      var existing = document.getElementById(STYLE_ID)
      if (existing !== null) {
        // A client-plugin HMR reload swaps this module without reloading the
        // page, so the element outlives the code that wrote it: refresh its
        // content, or new markup would meet the previous version's rules.
        if (existing.textContent !== CSS) existing.textContent = CSS
        return
      }
      var style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = CSS
      document.head.appendChild(style)
    }

    var CSS = `
/* The tab is drawn in the DeepSeek chat web's own design language. The shell
   ships that same design system (same token names, same light/dark switch on
   body[data-ds-dark-theme]), so every value below is asked of the shell first
   and falls back to the published chat.deepseek.com hex only when a token is
   absent from this deployment. */
.dsh-sc-root {
  --dsh-sc-bubble: var(--dsw-specific-bubble, #edf3fe);
  --dsh-sc-card: var(--dsw-specific-input-major, #fff);
  --dsh-sc-hairline: var(--dsw-alias-border-l2-darkmode-thin, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  --dsh-sc-accent: var(--dsw-alias-button-info-fill, #3964fe);
  --dsh-sc-accent-hover: var(--dsw-alias-button-info-hover, #5686fe);
  /* The shell's \`--dsw-alias-brand-text\` / \`--dsw-alias-button-ghost-active-*\`
     tokens used to carry the chat web's brand blue + blue-tinted fill; in the
     shipped shell they resolve to neutral greys, which made a selected chip
     indistinguishable from an unselected one. Derive the on-state from the
     send button's own blue instead (\`--dsh-sc-accent\` = button-info-fill), so
     a turned-on chip always reads blue and a turned-off one reads plain. */
  --dsh-sc-accent-text: var(--dsh-sc-accent);
  --dsh-sc-chip-on: color-mix(in srgb, var(--dsh-sc-accent) 10%, transparent);
  --dsh-sc-chip-on-line: color-mix(in srgb, var(--dsh-sc-accent) 38%, transparent);
  --dsh-sc-chip-on-hover: color-mix(in srgb, var(--dsh-sc-accent) 16%, transparent);
  --dsh-sc-font-delta: var(--dsh-content-font-delta, 0px);
  --dsh-sc-font-delta-2: var(--dsh-content-font-delta-secondary, 0px);

  display: flex; flex-direction: column; height: 100%; min-height: 0; position: relative;
  font-family: var(--dsw-font-family, inherit);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(22px + var(--dsh-sc-font-delta));
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
}

/* ── header ──────────────────────────────────────────────────────────── */
/* The chat web's top bar is quiet: no rule under it, the conversation name on
   the left, the new-chat action on the right. */
.dsh-sc-header {
  flex: none; display: flex; align-items: center; gap: 2px;
  min-height: 44px; box-sizing: border-box;
  padding: 6px 8px;
}
.dsh-sc-titleAnchor { flex: 1 1 auto; min-width: 0; max-width: 100%; }
.dsh-sc-titleButton {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; width: 100%;
  height: 30px; padding: 0 8px; border: none; background: transparent; cursor: pointer;
  border-radius: var(--dsw-radius-md); color: var(--dsw-alias-label-primary);
  font: inherit; font-weight: 500; text-align: left;
}
.dsh-sc-titleButton:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sc-titleText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dsh-sc-titleChevron { flex: none; color: var(--dsw-alias-label-tertiary); display: inline-flex; }
.dsh-sc-iconButton {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 28px; height: 28px; padding: 0; border: none; cursor: pointer;
  border-radius: var(--dsw-radius-md); background: transparent;
  color: var(--dsw-alias-label-secondary);
}
.dsh-sc-iconButton:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
}
.dsh-sc-iconButton:disabled { opacity: .4; cursor: default; }
.dsh-sc-toolBlock { margin-bottom: 2px; }

/* ── transcript ──────────────────────────────────────────────────────── */
/* One column, no avatars — the chat web puts the user's words in a tinted
   bubble on the right and lets the answer sit on the page itself. */
.dsh-sc-scroll {
  flex: 1 1 auto; min-height: 0; overflow-y: auto; overflow-x: hidden;
  padding: 4px 16px 8px; display: flex; flex-direction: column; gap: 20px;
}
.dsh-sc-scroll::-webkit-scrollbar { width: 8px; }
.dsh-sc-scroll::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-scrollbar-bg-l2, rgba(0,0,0,.15));
  border-radius: 4px;
}
.dsh-sc-scroll::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, rgba(0,0,0,.3)); }

/* The empty tab opens on the greeting the chat web opens on, over the whale. */
.dsh-sc-hero {
  margin: auto; display: flex; flex-direction: column; align-items: center; gap: 14px;
  padding: 24px 16px 48px; text-align: center;
}
.dsh-sc-heroMark { display: inline-flex; color: var(--dsh-sc-accent); }
.dsh-sc-heroTitle {
  font-size: calc(var(--dsh-content-font-size, 14px) + 4px); line-height: 30px;
  font-weight: 500; color: var(--dsw-alias-label-primary);
}
.dsh-sc-heroHint {
  max-width: 280px; color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(20px + var(--dsh-sc-font-delta-2));
}

.dsh-sc-msg { display: flex; flex-direction: column; min-width: 0; }
.dsh-sc-msgUser { align-items: flex-end; gap: 6px; }
.dsh-sc-bubbleUser {
  position: relative; max-width: calc(100% - 40px);
  padding: 10px 16px; border-radius: 22px;
  background: var(--dsh-sc-bubble);
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-sc-font-delta));
  white-space: pre-wrap; word-break: break-word;
  transition: background-color .3s ease;
}
.dsh-sc-assistant { width: 100%; gap: 2px; overflow-wrap: anywhere; }
.dsh-sc-answer { min-width: 0; overflow-x: auto; }
/* A wide code fence scrolls itself; a display:table does not become a scroll
   container in Chromium, so the answer box carries the horizontal scroll and
   a wide table stays reachable instead of being clipped by the transcript. */
.dsh-sc-answer :where(pre) { max-width: 100%; overflow-x: auto; }
/* The markdown renderer's plain-text fallback (see MarkdownBoundary): the same
   prose, just unformatted, so a kit that throws still leaves a readable answer. */
.dsh-sc-plain { white-space: pre-wrap; overflow-wrap: anywhere; }

/* The thinking trace: a muted block with no rule around it, headed by a
   disclosure that shimmers while the model is still thinking. */
.dsh-sc-thinkBody {
  padding: 2px 0 4px 22px;
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-sc-font-delta-2));
  white-space: pre-wrap; overflow-wrap: anywhere;
  max-height: 260px; overflow-y: auto;
}
.dsh-sc-metaRow {
  display: flex; align-items: center; gap: 6px; margin-top: 4px;
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(18px + var(--dsh-sc-font-delta-2));
}
.dsh-sc-metaError { color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error)); }

/* ── answer actions ──────────────────────────────────────────────────── */
/* Hover furniture, as on the web: quiet until the pointer is over the turn. */
.dsh-sc-actions { display: flex; align-items: center; gap: 2px; margin-top: 2px; min-height: 24px; }
/* On the tally line the row already owns the spacing and the height, so the
   button group drops its own and simply trails the numbers. The button keeps
   its box while hidden, so revealing it never reflows the line. */
.dsh-sc-tallyRow { gap: 2px; }
.dsh-sc-tallyRow .dsh-sc-actions { margin-top: 0; min-height: 0; }
.dsh-sc-action {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 26px; min-width: 26px; padding: 0 6px; border: none; cursor: pointer;
  border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font: inherit; font-size: 12px; line-height: 18px;
}
.dsh-sc-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
@media (hover: hover) and (pointer: fine) {
  .dsh-sc-actions { opacity: 0; transition: opacity .15s ease; }
  .dsh-sc-msg:hover .dsh-sc-actions,
  .dsh-sc-msg:focus-within .dsh-sc-actions { opacity: 1; }
}
.dsh-sc-alerts { flex: none; display: flex; flex-direction: column; gap: 6px; padding: 0 12px 8px; }
.dsh-sc-alert {
  display: flex; align-items: flex-start; gap: 6px; padding: 6px 8px;
  border-radius: var(--dsw-radius-md);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px)); line-height: 20px;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.dsh-sc-alertError {
  color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-error));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc5050) 10%, transparent);
}
.dsh-sc-alertNotice {
  color: var(--dsw-alias-state-warn-label, var(--dsw-alias-label-secondary));
  background: var(--dsw-alias-state-warn-tertiary, rgba(230,160,30,.12));
}
.dsh-sc-alertIcon { flex: none; margin-top: 2px; }
.dsh-sc-alertText { flex: 1 1 auto; min-width: 0; }
.dsh-sc-alertClose {
  flex: none; width: 24px; height: 24px; margin: -3px -4px 0 0; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: var(--dsw-radius-sm); background: transparent;
  color: inherit; opacity: .7; cursor: pointer;
}
.dsh-sc-alertClose:hover { opacity: 1; background: var(--dsw-alias-interactive-bg-hover); }
/* The way back down when the reader has scrolled up in a live transcript. */
.dsh-sc-jump {
  position: sticky; bottom: 6px; align-self: flex-end; flex: none; z-index: 2;
  width: 30px; height: 30px; padding: 0; margin-left: auto;
  display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid var(--dsh-sc-hairline); border-radius: 999px; cursor: pointer;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary);
  box-shadow: 0 2px 8px var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .16));
}
.dsh-sc-jump:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }

/* ── attachments ─────────────────────────────────────────────────────── */
.dsh-sc-thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
.dsh-sc-msgUser .dsh-sc-thumbs { justify-content: flex-end; }
.dsh-sc-thumb {
  position: relative; width: 64px; height: 64px; flex: none; overflow: hidden;
  border-radius: 12px; background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsh-sc-hairline);
}
.dsh-sc-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; cursor: zoom-in; }
/* The image itself is wrapped in a button: a lightbox has to be reachable with
   the keyboard, and an img with onClick is not. */
.dsh-sc-thumbOpen {
  display: block; width: 100%; height: 100%; padding: 0; border: none;
  background: transparent; cursor: zoom-in; border-radius: inherit; overflow: hidden;
}
.dsh-sc-thumbPlaceholder {
  display: flex; align-items: center; justify-content: center; text-align: center;
  width: 100%; height: 100%; padding: 4px; color: var(--dsw-alias-label-tertiary);
  font-size: 11px; line-height: 14px;
}
/* 24px: the WCAG 2.2 AA minimum for a pointer target (it used to be 18px). */
.dsh-sc-thumbRemove {
  position: absolute; top: 2px; right: 2px; width: 24px; height: 24px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: 999px; cursor: pointer;
  background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,.5));
  color: var(--dsw-static-neutral-00, #fff);
}
/* The hover used the primary label as a fill, which is near-white in the dark
   theme — a white glyph on a white disc. Use the ground colour for the glyph. */
.dsh-sc-thumbRemove:hover { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-base); }

/* ── composer ────────────────────────────────────────────────────────── */
/* One card: a rounded 24px surface with a hairline, the textarea on top and
   the control row under it. The chat web drops the shadow in dark mode. */
.dsh-sc-composer {
  flex: none; display: flex; flex-direction: column; align-items: center;
  padding: 4px 12px 6px;
}
.dsh-sc-card {
  box-sizing: border-box; width: 100%; position: relative;
  display: flex; flex-direction: column; gap: 2px; padding-top: 8px;
  border: 1px solid var(--dsh-sc-hairline);
  border-radius: 24px;
  background: var(--dsh-sc-card);
  box-shadow: 0 4px 12px rgba(0, 0, 0, .02), 0 2px 2px rgba(72, 104, 178, .01), 0 30px 60px rgba(72, 104, 178, .03);
  transition: border-color .15s ease;
}
body[data-ds-dark-theme] .dsh-sc-card { box-shadow: none; }
.dsh-sc-cardFocused { border-color: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16)); }
.dsh-sc-cardDropping { border-style: dashed; border-color: var(--dsh-sc-accent); }
.dsh-sc-cardAttached { padding-top: 12px; }
.dsh-sc-cardAttached .dsh-sc-thumbs { padding: 0 16px; }
.dsh-sc-input {
  width: 100%; box-sizing: border-box; display: block;
  /* 180px matches the growth cap in resize(); the stylesheet used to say
     336px, a value no code path ever produced. */
  min-height: 44px; max-height: 180px; resize: none; border: none; outline: none;
  background: transparent; color: inherit;
  font-family: inherit;
  font-size: var(--dsh-content-font-size, 14px);
  line-height: calc(24px + var(--dsh-sc-font-delta));
  padding: 4px 12px 0 16px;
  caret-color: var(--dsh-sc-accent);
}
.dsh-sc-input::placeholder { color: var(--dsw-alias-label-caption, var(--dsw-alias-label-dimmed)); }
/* The chat web lays its toolbar out in one row: the tools keep their size and
   the trailing group absorbs what is left, so the model name ellipsizes rather
   than pushing the send button around. A sidebar narrower than the two chips
   plus a readable model name is allowed to wrap instead of truncating to
   nothing. */
.dsh-sc-row {
  position: relative; display: flex; flex-wrap: wrap; align-items: center;
  gap: 6px 8px; min-width: 0; padding: 0 8px 6px;
}
.dsh-sc-tools { display: flex; align-items: center; gap: 8px; flex: 0 1 auto; min-width: 0; }
.dsh-sc-trailing {
  display: flex; align-items: center; gap: 8px;
  flex: 1 1 auto; min-width: 0; margin-left: auto; justify-content: flex-end;
}
.dsh-sc-add {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 28px; height: 28px; padding: 0; border: none; cursor: pointer;
  border-radius: 999px; corner-shape: round;
  background: var(--dsw-specific-selector, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
}
.dsh-sc-add:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-solid, var(--dsw-alias-interactive-bg-hover)); }
.dsh-sc-add:disabled { opacity: .4; cursor: default; }
/* The chat web's toggle chips: an 18px-radius capsule with a hairline, its
   selected state tinted brand-blue rather than filled grey. The kit's Pill
   supplies the semantics; these rules supply the geometry and the palette. */
.dsh-sc-chip.dsh-sc-chip {
  flex: none; height: 28px; padding: 0 10px; gap: 4px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  border-radius: 18px; corner-shape: round;
  background: transparent; color: var(--dsw-alias-label-primary);
  font-size: 13px; font-weight: 500; line-height: 20px;
  transition: background-color .2s ease, border-color .2s ease, color .2s ease;
}
.dsh-sc-chip.dsh-sc-chip:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sc-chip.dsh-sc-chipOn {
  background: var(--dsh-sc-chip-on);
  border-color: var(--dsh-sc-chip-on-line);
  color: var(--dsh-sc-accent-text);
  box-shadow: none;
}
.dsh-sc-chip.dsh-sc-chipOn:hover:not(:disabled) { background: var(--dsh-sc-chip-on-hover); }
.dsh-sc-chip.dsh-sc-chip:disabled { opacity: .4; cursor: default; }
/* No search provider mounted: dimmed, but still a button — clicking re-probes
   the catalog instead of leaving the reader with a dead control. */
.dsh-sc-chip.dsh-sc-chipUnavailable { opacity: .55; }
/* A long level name shortens rather than pushing the model chip off the row. */
.dsh-sc-effortChip { max-width: 150px; }
.dsh-sc-caveat {
  flex: none; padding: 6px 0 0; text-align: center;
  font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary);
}
.dsh-sc-picker {
  position: absolute; bottom: calc(100% + 8px); right: -9px; z-index: 30;
  width: max-content; min-width: 248px;
  /* Bounded by the page, but also by the composer row it hangs off: a long
     model id used to push a 360px card past a 320px sidebar, where the tab's
     own overflow: hidden cut its left edge off. 100% + 8px offsets the
     row's right padding and the -9px hang. */
  max-width: min(360px, calc(100vw - 24px), calc(100% + 8px));
  display: flex; flex-direction: column; max-height: min(62vh, 540px);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsh-sc-hairline);
  border-radius: var(--dsw-radius-lg);
  box-shadow: 0 12px 32px var(--dsw-alias-bg-mask-1, rgba(0,0,0,.24));
}
.dsh-sc-pickerHead { flex: none; display: flex; align-items: center; gap: 6px; padding: 8px 10px 4px; }
.dsh-sc-pickerTitle { flex: 1 1 auto; font-weight: 600; }
.dsh-sc-pickerBody { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 2px 4px 6px; }
.dsh-sc-pickerGroup {
  display: flex; align-items: center; gap: 6px;
  margin: 4px 4px 2px; padding: 4px 8px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-weight: 600;
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height: 18px;
}
.dsh-sc-pickerGroupDot {
  flex: none; width: 6px; height: 6px; border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-fill, currentColor); opacity: .7;
}
.dsh-sc-pickerRow {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 6px 8px;
  border: none; border-radius: var(--dsw-radius-md); background: transparent;
  color: inherit; font: inherit; cursor: pointer; text-align: left;
}
.dsh-sc-pickerRow:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sc-pickerRowActive { background: var(--dsw-alias-button-ghost-active-fill); }
.dsh-sc-rowMain { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dsh-sc-pickerName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sc-pickerId {
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary); font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
}
.dsh-sc-pickerCheck { flex: none; display: inline-flex; color: var(--dsw-alias-label-primary); }
.dsh-sc-pickerEmpty { padding: 10px 8px; color: var(--dsw-alias-label-tertiary); }
.dsh-sc-modelButton {
  display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%;
  height: 28px; padding: 0 6px 0 8px; border: none; cursor: pointer;
  border-radius: var(--dsw-radius-sm); background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 13px; font-weight: 500; line-height: 20px;
}
.dsh-sc-modelButton:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-sc-modelName { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The send control is the brand-blue circle of the chat web; while a turn is
   in flight the same circle carries the stop glyph instead. */
.dsh-sc-send {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 34px; height: 34px; padding: 0; border: none; cursor: pointer;
  border-radius: 999px; corner-shape: round;
  background: var(--dsh-sc-accent);
  color: #fff;
  transition: background-color .2s ease;
}
.dsh-sc-send:hover:not(:disabled) { background: var(--dsh-sc-accent-hover); }
.dsh-sc-send:disabled { opacity: .4; cursor: default; }

/* ── menu rows ───────────────────────────────────────────────────────── */
/* Caps the dropdown card: the kit leaves a list carrying a submenu unscrolled,
   and an unmeasured-height list is placed off the bottom of the window. */
.dsh-sc-menuList { max-height: min(60vh, 460px); overflow-y: auto; }
.dsh-sc-menuRow { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-sc-menuMain { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sc-menuNote {
  margin-left: 6px; color: var(--dsw-alias-label-dimmed);
  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);
}

/* ── conversation panel ──────────────────────────────────────────────── */
/* The switcher is the model picker's card, hanging off the header instead of
   the composer: same surface, its own anchor and a different corner. */
.dsh-sc-convAnchor { position: relative; flex: 1 1 auto; min-width: 0; max-width: 100%; }
/* Stretched to the tab's own width rather than to a fixed 380px: a narrow
   sidebar is the normal case, and a card wider than its pane is clipped by the
   tab's overflow: hidden instead of being scrollable. */
.dsh-sc-convPanel {
  top: calc(100% + 6px); bottom: auto; left: -6px; right: -6px;
  width: auto; min-width: 0; max-width: none;
  /* A record list, not a page: one line per record means the same cap already
     holds three times the entries, and the card stops covering the transcript
     it exists to switch away from. */
  max-height: min(52vh, 420px);
}
/* The count rides at the end of the search box: the card has no title row of
   its own — the button it hangs off already says 对话记录. */
.dsh-sc-convCount {
  flex: none; color: var(--dsw-alias-label-dimmed);
  font-size: 11px; line-height: 16px;
}
.dsh-sc-convSearch {
  flex: none; display: flex; align-items: center; gap: 6px;
  margin: 4px 6px 2px; padding: 0 8px; cursor: text;
  border: 1px solid var(--dsh-sc-hairline); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-sc-convSearch:focus-within { border-color: var(--dsh-sc-accent); }
.dsh-sc-convSearchIcon { flex: none; display: inline-flex; color: var(--dsw-alias-label-tertiary); }
.dsh-sc-convSearchInput {
  flex: 1 1 auto; min-width: 0; height: 26px; padding: 0;
  border: none; background: transparent; color: inherit;
  font: inherit; font-size: var(--dsh-content-font-size-secondary, 13px);
  outline: none;
}
.dsh-sc-convSearchInput::-webkit-search-cancel-button { cursor: pointer; }
.dsh-sc-convPanel .dsh-sc-pickerBody { padding: 0 4px 4px; }
.dsh-sc-convPanel .dsh-sc-pickerEmpty { padding: 8px; }
/* The day headings are captions over a scan list. The model picker's filled
   bands cost almost a row of height each, and three of them read as three
   cards stacked inside one card. */
.dsh-sc-convPanel .dsh-sc-pickerGroup {
  margin: 6px 4px 0; padding: 0 8px;
  border-radius: 0; background: transparent;
  color: var(--dsw-alias-label-tertiary);
  font-weight: 500; font-size: 11px; line-height: 16px;
}
.dsh-sc-convPanel .dsh-sc-pickerBody > .dsh-sc-pickerGroup:first-child { margin-top: 2px; }
.dsh-sc-convPanel .dsh-sc-pickerGroupDot { display: none; }
/* One line: title, then the short stamp. The excerpt that used to be a second
   line is still the row's tooltip, so nothing is lost but the height.
   The row's two actions float over the right edge on hover; the gradient
   keeps the stamp legible underneath them. */
.dsh-sc-convRow { position: relative; display: flex; align-items: stretch; }
.dsh-sc-convRow .dsh-sc-pickerRow {
  flex: 1 1 auto; min-height: 28px; padding: 0 66px 0 8px;
  font-size: var(--dsh-content-font-size-secondary, 13px); line-height: 22px;
}
.dsh-sc-convRow .dsh-sc-pickerName { flex: 1 1 auto; min-width: 0; }
.dsh-sc-convRow .dsh-sc-menuNote { flex: none; }
.dsh-sc-convActions {
  position: absolute; top: 50%; right: 4px; transform: translateY(-50%);
  display: flex; align-items: center; gap: 2px;
  padding-left: 12px;
  opacity: 0; pointer-events: none;
  transition: opacity .12s ease;
  background: linear-gradient(to right, transparent, var(--dsw-alias-bg-layer-1) 12px);
}
.dsh-sc-pickerRowActive + .dsh-sc-convActions {
  background: linear-gradient(to right, transparent, var(--dsw-alias-button-ghost-active-fill) 12px);
}
.dsh-sc-convRow:hover .dsh-sc-convActions,
.dsh-sc-convRow:focus-within .dsh-sc-convActions { opacity: 1; pointer-events: auto; }
.dsh-sc-convAction {
  display: inline-flex; align-items: center; justify-content: center;
  height: 20px; min-width: 20px; padding: 0 5px;
  border: none; border-radius: var(--dsw-radius-sm); cursor: pointer;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 11px; line-height: 20px;
}
.dsh-sc-convAction:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
}
.dsh-sc-convAction:disabled { opacity: .5; cursor: default; }
.dsh-sc-convActionDanger:hover:not(:disabled) {
  color: var(--dsw-alias-label-error, #e5484d);
}
.dsh-sc-convRename {
  flex: 1 1 auto; min-width: 0; height: 26px; margin: 1px 4px;
  padding: 0 8px; box-sizing: border-box;
  border: 1px solid var(--dsh-sc-accent); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1); color: inherit; font: inherit;
  outline: none;
}
.dsh-sc-convFoot {
  flex: none; display: flex; align-items: center; gap: 4px; flex-wrap: wrap;
  padding: 4px 6px 5px; border-top: 1px solid var(--dsh-sc-hairline);
}
.dsh-sc-convFootButton {
  display: inline-flex; align-items: center; gap: 3px;
  height: 24px; padding: 0 6px; border: none; border-radius: var(--dsw-radius-md);
  background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; cursor: pointer;
}
.dsh-sc-convFootButton:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);
}
.dsh-sc-convFootButton:disabled { opacity: .5; cursor: default; }
.dsh-sc-convFootButtonQuiet {
  margin-left: auto; color: var(--dsw-alias-label-tertiary);
  font-size: 11px;
}
.dsh-sc-badge {
  flex: none; display: inline-flex; align-items: center; height: 18px; padding: 0 5px;
  border-radius: 999px; background: var(--dsw-alias-markdown-tag, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 18px;
}

/* ── fallback kit (only when the shell's component kit is unavailable) ── */
.dsh-sc-fbAnchor { display: inline-flex; position: relative; }
.dsh-sc-fbButton {
  display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 10px;
  border: none; border-radius: var(--dsw-radius-md); cursor: pointer; font: inherit;
  background: transparent; color: var(--dsw-alias-label-primary);
}
.dsh-sc-fbButton:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sc-fbButton-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dsh-sc-fbIcon { display: inline-flex; align-items: center; }
.dsh-sc-fbPill {
  display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px;
  border: none; border-radius: 999px; font: inherit; font-size: 12px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
}
.dsh-sc-fbPillActive { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-button-ghost-active-fill); }
.dsh-sc-fbTooltip { display: inline-flex; }
.dsh-sc-fbMenu {
  position: absolute; z-index: 40; top: calc(100% + 4px); left: 0; min-width: 220px; max-height: min(60vh, 460px);
  overflow: auto; padding: 4px; border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 8px 24px var(--dsw-alias-bg-mask-1, rgba(0,0,0,.2));
}
.dsh-sc-fbMenuTop { top: auto; bottom: calc(100% + 4px); }
.dsh-sc-fbMenuEnd { left: auto; right: 0; }
.dsh-sc-fbMenuItem {
  display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 7px;
  border: none; border-radius: var(--dsw-radius-md); cursor: pointer; font: inherit;
  background: transparent; color: var(--dsw-alias-label-primary); text-align: left;
}
.dsh-sc-fbMenuItem:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-sc-fbMenuItemNested { padding-left: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-sc-fbMenuItemDanger { color: var(--dsw-alias-label-error); }
.dsh-sc-fbMenuLabel { padding: 6px 7px 2px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.dsh-sc-fbMenuLabelText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-sc-fbMenuSep { height: 1px; margin: 4px 6px; background: var(--dsw-alias-border-l2); }
.dsh-sc-fbDisclosure { display: flex; flex-direction: column; }
.dsh-sc-fbDisclosureHead {
  display: flex; align-items: center; gap: 6px; padding: 2px 0; border: none;
  background: transparent; cursor: pointer; font: inherit; color: var(--dsw-alias-label-secondary);
}
.dsh-sc-fbDisclosureChevron { width: 10px; }
.dsh-sc-fbDisclosureBody { padding-top: 4px; }
.dsh-sc-lightbox {
  position: fixed; inset: 0; z-index: 80; display: flex; align-items: center; justify-content: center;
  background: var(--dsw-alias-bg-mask-1, rgba(0,0,0,.72)); cursor: zoom-out;
}
.dsh-sc-lightbox img { max-width: 92vw; max-height: 92vh; }

/* ── focus and motion ────────────────────────────────────────────────── */
/* The shell styles its own controls; these are the plugin's own buttons, and
   they must show a focus ring when the keyboard reaches them. The textarea and
   the scrolling transcript opt out: their focus is visible from the card border
   and the scroll position respectively. */
.dsh-sc-iconButton:focus-visible,
.dsh-sc-titleButton:focus-visible,
.dsh-sc-modelButton:focus-visible,
.dsh-sc-chip:focus-visible,
.dsh-sc-add:focus-visible,
.dsh-sc-send:focus-visible,
.dsh-sc-action:focus-visible,
.dsh-sc-pickerRow:focus-visible,
.dsh-sc-thumbOpen:focus-visible,
.dsh-sc-thumbRemove:focus-visible,
.dsh-sc-alertClose:focus-visible,
.dsh-sc-jump:focus-visible,
.dsh-sc-fbButton:focus-visible,
.dsh-sc-fbPill:focus-visible,
.dsh-sc-fbMenuItem:focus-visible,
.dsh-sc-fbDisclosureHead:focus-visible {
  outline: 2px solid var(--dsh-sc-accent);
  outline-offset: 2px;
}
.dsh-sc-input:focus-visible { outline: none; }
/* The thumbnail clips its children (round corners), so a ring drawn outside
   the image button would be invisible: pull it inside the box instead. */
.dsh-sc-thumbOpen:focus-visible,
.dsh-sc-thumbRemove:focus-visible { outline-offset: -3px; }
.dsh-sc-scroll:focus-visible { outline: 2px solid var(--dsh-sc-accent); outline-offset: -2px; border-radius: var(--dsw-radius-md); }

@media (prefers-reduced-motion: reduce) {
  .dsh-sc-root *,
  .dsh-sc-root *::before,
  .dsh-sc-root *::after {
    animation-duration: .01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: .01ms !important;
    scroll-behavior: auto !important;
  }
}
/* A dropped file is accepted anywhere on the tab; the composer card says so. */
.dsh-sc-root.dsh-sc-dropping .dsh-sc-card { border-style: dashed; border-color: var(--dsh-sc-accent); }
`

    // ── components ──────────────────────────────────────────────────────────

    /**
     * The stamp a one-line record row can afford: `HH:MM` today, `M/D` before
     * that, `YY/M/D` once the year differs from now.
     *
     * The day headings already say 今天 / 昨天, so repeating the date on every
     * row only costs width; the full stamp lives in the row's tooltip.
     */
    function formatTime(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      var date = new Date(value)
      var now = new Date()
      var pad = (number) => (number < 10 ? '0' + number : String(number))
      var sameDay =
        date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
      if (sameDay) return pad(date.getHours()) + ':' + pad(date.getMinutes())
      var stamp = (date.getMonth() + 1) + '/' + date.getDate()
      return date.getFullYear() === now.getFullYear() ? stamp : String(date.getFullYear()).slice(2) + '/' + stamp
    }

    /** The unabbreviated stamp, for a tooltip: `YYYY/MM/DD HH:MM`. */
    function formatStamp(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return ''
      var date = new Date(value)
      var pad = (number) => (number < 10 ? '0' + number : String(number))
      return date.getFullYear() + '/' + pad(date.getMonth() + 1) + '/' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    /**
     * Which heading a conversation belongs under, by when it was last touched.
     *
     * The boundaries are calendar days, not 24-hour spans: at 00:30 the answer
     * from two hours ago belongs to 昨天, not to 今天.
     *
     * @param value - the conversation's `updatedAt` in ms.
     * @param now - the instant to measure against.
     * @returns `{ key, label }` for the group it falls in.
     */
    function dayBucket(value, now) {
      var at = typeof value === 'number' && Number.isFinite(value) ? value : now
      var today = new Date(now)
      var startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
      var day = 24 * 60 * 60 * 1000
      if (at >= startOfToday) return { key: 'today', label: '今天' }
      if (at >= startOfToday - day) return { key: 'yesterday', label: '昨天' }
      if (at >= startOfToday - 6 * day) return { key: 'week', label: '本周' }
      return { key: 'earlier', label: '更早' }
    }

    /**
     * Render one kit icon, or nothing when this deployment has no glyph for it.
     *
     * The kit is versioned independently of this plugin, so a missing export is
     * normal drift rather than a bug; returning null keeps a decorative glyph
     * from taking the tab down.
     *
     * @param face - a component face from `ui.icons`.
     * @param size - pixel size.
     * @returns the icon element, or null.
     */
    function renderIcon(face, size) {
      return face === null || face === undefined || (typeof face !== 'function' && typeof face !== 'object')
        ? null
        : h(face, { size: size })
    }

    /**
     * Whether one element is actually on screen right now.
     *
     * A tab type registered with `keepMounted` keeps its body mounted while the
     * sidebar belongs to a session that is not the active one — the shell
     * renders one sidebar per session and hides the inactive ones with
     * `display: none` rather than unmounting them. The dropdowns escape their
     * own container by portalling into `document.body`, which is the point of
     * the portal and also its trap: an instance nobody can see would still
     * paint its menu, at the viewport corner, with no anchor under it.
     *
     * @param node - the element to test, or null before the ref has attached.
     * @returns whether a floating layer anchored inside it may be painted.
     */
    function isOnScreen(node) {
      if (node === null || node === undefined || typeof node.getBoundingClientRect !== 'function') return true
      if (typeof node.checkVisibility === 'function') {
        try {
          // `visibility: hidden` on an ancestor leaves a real box behind, and
          // only this call sees it; a `display: none` ancestor fails both.
          if (node.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }) !== true) return false
        } catch {
          // An engine that rejects the options object still gets the rect test.
        }
      }
      var rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      var view = node.ownerDocument === undefined || node.ownerDocument === null ? null : node.ownerDocument.defaultView
      if (view === null || view === undefined) return true
      var width = typeof view.innerWidth === 'number' ? view.innerWidth : 0
      var height = typeof view.innerHeight === 'number' ? view.innerHeight : 0
      if (width <= 0 || height <= 0) return true
      // The shell slides a closed sidebar out with a transform, which leaves the
      // box intact: off the viewport counts as off screen too.
      return rect.bottom > 0 && rect.right > 0 && rect.top < height && rect.left < width
    }

    /**
     * Track whether this tab body is on screen, re-measuring for as long as a
     * floating layer is asking to be drawn.
     *
     * @param ref - the body's root element.
     * @param active - whether a dropdown wants to open in this instance.
     * @returns whether it may open here.
     */
    function useOnScreen(ref, active) {
      var tracked = React.useState(true)
      var onScreen = tracked[0]
      var setOnScreen = tracked[1]
      React.useLayoutEffect(() => {
        if (active !== true) return
        var next = isOnScreen(ref.current)
        if (next !== onScreen) setOnScreen(next)
      })
      return onScreen
    }

    /**
     * One icon button with the shell's tooltip.
     * @param props - `label`, `icon`, and the button's own props.
     */
    function IconButton(props) {
      var rest = Object.assign({}, props)
      delete rest.label
      delete rest.icon
      delete rest.className
      var button = h(
        'button',
        Object.assign({ type: 'button' }, rest, {
          className: 'dsh-sc-iconButton' + (props.className ? ' ' + props.className : ''),
          'aria-label': props.label,
        }),
        renderIcon(props.icon, 16),
      )
      return props.label ? h(ui.Tooltip, { label: props.label, side: 'bottom' }, button) : button
    }

    /**
     * The message's images: thumbnails that open the shell's lightbox.
     * @param props - `attachments`, optional `onRemove`, and `label` for remove buttons.
     */
    function AttachmentStrip(props) {
      var opened = React.useState(null)
      var zoomed = opened[0]
      var setZoomed = opened[1]
      var items = props.attachments || []

      var thumbs = items.map((attachment) =>
        h(
          'div',
          { className: 'dsh-sc-thumb', key: attachment.id },
          h(Thumbnail, { attachment: attachment, onOpen: (url, alt) => setZoomed({ url: url, alt: alt }) }),
          props.onRemove
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sc-thumbRemove',
                  title: '移除这张图片',
                  'aria-label': '移除这张图片',
                  onClick: () => props.onRemove(attachment.id),
                },
                renderIcon(ui.icons.close, 12),
              )
            : null,
        ),
      )

      return h(
        React.Fragment,
        null,
        h('div', { className: 'dsh-sc-thumbs' }, thumbs),
        zoomed !== null
          ? h(ui.ImageLightbox, {
              src: zoomed.url,
              alt: zoomed.alt || '图片',
              labels: { dialog: '图片预览', close: '关闭' },
              onClose: () => setZoomed(null),
            })
          : null,
      )
    }

    /**
     * One thumbnail's bytes: a local preview URL while the image is still in the
     * composer, the host's temp store otherwise.
     * @param props - `attachment` and `onOpen`.
     */
    function Thumbnail(props) {
      var attachment = props.attachment
      var local = typeof attachment.previewUrl === 'string' ? attachment.previewUrl : ''
      var loaded = React.useState(local)
      var url = loaded[0]
      var setUrl = loaded[1]
      var failed = React.useState(false)
      var broken = failed[0]
      var setBroken = failed[1]

      React.useEffect(() => {
        if (local.length > 0) {
          setUrl(local)
          return undefined
        }
        var cancelled = false
        loadAttachmentUrl(attachment.id)
          .then((value) => {
            if (!cancelled) setUrl(value)
          })
          .catch(() => {
            if (!cancelled) setBroken(true)
          })
        return () => {
          cancelled = true
        }
      }, [attachment.id, local])

      var reason = attachment.error ? attachment.error.message || '这张图片无法读取' : broken ? '图片已过期' : ''
      if (reason !== '') {
        return h('div', { className: 'dsh-sc-thumbPlaceholder', title: reason }, reason)
      }
      if (url.length === 0) {
        return h('div', { className: 'dsh-sc-thumbPlaceholder' }, h(ui.TextShimmer, { active: true }, '载入中'))
      }
      // A button, not a bare image: the lightbox must be reachable with the
      // keyboard, and the image alone is not a focusable control.
      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-sc-thumbOpen',
          title: attachment.name || '图片',
          'aria-label': (attachment.name || '图片') + '，查看大图',
          onClick: () => props.onOpen(url, attachment.name),
        },
        h('img', { src: url, alt: '', 'aria-hidden': 'true' }),
      )
    }

    /**
     * The heading of one turn's thinking trace, in the chat web's own words.
     *
     * `已思考（用时 N 秒）` needs a duration, which the host only records for
     * turns this build produced; a trace restored from an older transcript, or
     * one whose timing never arrived, is headed by the bare verb rather than a
     * fabricated number.
     *
     * @param message - the assistant message carrying the trace.
     * @returns the localized heading.
     */
    function thinkingTitle(message) {
      if (message.status === 'streaming') return '正在思考'
      if (message.status === 'aborted') return '思考已停止'
      var ms = typeof message.reasoningMs === 'number' && Number.isFinite(message.reasoningMs) ? message.reasoningMs : 0
      if (ms <= 0) return '已思考'
      // The web rounds up to a whole second and never prints 0.
      return '已思考（用时 ' + Math.max(1, Math.round(ms / 1000)) + ' 秒）'
    }

    /**
     * One span of milliseconds in the tab's own words.
     *
     * A whole-second reading is the official site's habit for the thinking
     * header, but a turn's total is worth more resolution at the fast end: a
     * two-second answer and a nine-second one are different animals, while a
     * two-minute one only needs its minutes.
     *
     * @param ms - the span, in milliseconds.
     * @returns the localized phrase, or '' when there is no span to name.
     */
    function durationText(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
      var seconds = ms / 1000
      if (seconds < 9.95) return Math.max(0.1, Math.round(seconds * 10) / 10).toFixed(1) + ' 秒'
      if (seconds < 59.5) return Math.round(seconds) + ' 秒'
      var minutes = Math.floor(seconds / 60)
      var rest = Math.round(seconds - minutes * 60)
      if (rest === 60) {
        minutes += 1
        rest = 0
      }
      return rest === 0 ? minutes + ' 分' : minutes + ' 分 ' + rest + ' 秒'
    }

    /**
     * When the turn behind one assistant message began, as the transcript
     * itself remembers it.
     *
     * The host records `durationMs` on every turn this build commits, but a
     * transcript written before that field existed still carries the two
     * instants it would have been measured between: the `at` of the user
     * message being answered, and the `at` the host stamps on the assistant row
     * when it commits the turn. Reading them back gives old history the same
     * line a fresh turn gets, instead of a blank nobody can explain.
     *
     * @param messages - the whole transcript, in order.
     * @param index - the assistant message's position in it.
     * @returns the turn's start in epoch milliseconds, or 0 when unknown.
     */
    function turnStartedAt(messages, index) {
      for (var at = index - 1; at >= 0; at -= 1) {
        if (messages[at].role !== 'user') continue
        return typeof messages[at].at === 'number' ? messages[at].at : 0
      }
      return 0
    }

    /**
     * How long one assistant turn took, in milliseconds.
     *
     * A row the tab is still holding optimistically is skipped: its `at` is the
     * moment the words were typed, on both sides of the turn, so the difference
     * between them would be the time between two writes rather than the wait
     * for an answer. Such a row measures itself once the turn stops.
     *
     * @param message - the assistant message.
     * @param startedAt - the turn's start, when the transcript knows it.
     * @returns the span in milliseconds, or 0 when it cannot be known.
     */
    function turnDuration(message, startedAt) {
      var recorded = message.durationMs
      if (typeof recorded === 'number' && Number.isFinite(recorded) && recorded > 0) return recorded
      if (typeof message.id === 'string' && message.id.indexOf('local-') === 0) return 0
      if (typeof message.at !== 'number' || typeof startedAt !== 'number' || startedAt <= 0) return 0
      return message.at > startedAt ? message.at - startedAt : 0
    }

    /**
     * The collapsible reasoning trace of one assistant turn.
     * @param props - `message`, `open`, and `onToggle`.
     */
    function ReasoningRow(props) {
      var running = props.message.status === 'streaming'
      return h(
        ui.DisclosureRow,
        {
          icon: renderIcon(ui.icons.think, 16),
          title: h(ui.TextShimmer, { active: running }, thinkingTitle(props.message)),
          open: props.open === true,
          expandable: true,
          running: running,
          onToggle: props.onToggle,
          expandOnRowClick: true,
        },
        h('div', { className: 'dsh-sc-thinkBody', 'data-dsh-sc': 'thinking' }, props.message.reasoning),
      )
    }

    /**
     * The web searches one assistant turn ran.
     *
     * A running search shimmers, a finished one collapses into a disclosure the
     * reader can open for the sources, and a failed one says so instead of
     * pretending the answer came from nowhere.
     *
     * @param props - `rows`, the open row's id, and its toggle.
     */
    function ToolActivity(props) {
      return h(
        React.Fragment,
        null,
        (props.rows || []).map((row) => {
          if (row.status === 'running') {
            return h(
              'div',
              { className: 'dsh-sc-metaRow', key: row.id, 'data-dsh-sc': 'tool-running' },
              renderIcon(ui.icons.search, 14),
              h(ui.TextShimmer, { active: true }, '正在搜索：' + ((row.queries || []).join('、') || '…')),
            )
          }
          if (row.status === 'error') {
            return h(
              'div',
              { className: 'dsh-sc-metaRow dsh-sc-metaError', key: row.id, 'data-dsh-sc': 'tool-error' },
              renderIcon(ui.icons.warning, 14),
              h('span', null, '联网搜索暂不可用：' + (row.message || '未知错误')),
            )
          }
          const sources = row.sources || []
          const markdown = sources
            .map((source) => {
              const label = source.title && source.title.length > 0 ? source.title : source.url
              const note = typeof source.snippet === 'string' && source.snippet.length > 0 ? ` — ${source.snippet}` : ''
              return `- [${label}](${source.url})${note}`
            })
            .join('\n')
          return h(
            'div',
            { className: 'dsh-sc-toolBlock', key: row.id, 'data-dsh-sc': 'tool-done' },
            h(
              ui.DisclosureRow,
              {
                icon: renderIcon(ui.icons.globe, 16),
                title: sources.length > 0 ? `搜索到 ${sources.length} 个网页` : '没有找到相关网页',
                open: props.openId === row.id,
                expandable: sources.length > 0,
                onToggle: () => props.onToggle(row.id),
                expandOnRowClick: true,
              },
              h(
                MarkdownBoundary,
                { text: markdown },
                h(ui.MarkdownText, { text: markdown, variant: 'compact', labels: MARKDOWN_LABELS }),
              ),
            ),
          )
        }),
      )
    }

    /**
     * Keep a throw from the shell's Markdown renderer from taking the tab down.
     *
     * The kit is versioned independently of this plugin, so a face it draws can
     * start throwing after an app update — an incomplete label bag, a renamed
     * prop. React's own recovery is not enough in this seat: the sidebar slot
     * runtime answers a crashing entry by retiring it, which blanks the whole
     * pane for the rest of the page's life. This boundary keeps the answer on
     * screen as plain text instead, and the tab stays usable.
     *
     * @param props - `text`, the markdown source kept as the fallback body.
     */
    class MarkdownBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      /** Swap to the plain-text body on the next render after a crash. */
      static getDerivedStateFromError() {
        return { failed: true }
      }

      /** Report once per crash; the boundary itself is the user-visible part. */
      componentDidCatch(error) {
        console.warn('[sidebar-chat] markdown renderer failed; showing plain text', error)
      }

      /** Render the kit's output, or the plain text when it threw. */
      render() {
        if (this.state.failed === true) {
          return h('div', { className: 'dsh-sc-plain' }, String(this.props.text || ''))
        }
        return this.props.children
      }
    }

    /**
     * One transcript turn.
     * @param props - the message, the message-kind handlers, and open/close state.
     */
    function MessageRow(props) {
      var message = props.message
      var isUser = message.role === 'user'

      if (isUser) {
        return h(
          'div',
          { className: 'dsh-sc-msg dsh-sc-msgUser', 'data-dsh-sc': 'message-user' },
          (message.attachments || []).length > 0 ? h(AttachmentStrip, { attachments: message.attachments }) : null,
          (message.text || '').length > 0 ? h('div', { className: 'dsh-sc-bubbleUser' }, message.text) : null,
        )
      }

      var children = []
      if (Array.isArray(message.tools) && message.tools.length > 0) {
        children.push(
          h(ToolActivity, {
            key: 'tools',
            rows: message.tools,
            openId: props.openTool,
            onToggle: props.onToggleTool,
          }),
        )
      }
      var reasoning = typeof message.reasoning === 'string' ? message.reasoning : ''
      if (reasoning.length > 0) {
        children.push(
          h(ReasoningRow, {
            key: 'reasoning',
            message: message,
            open: props.openReasoning === true,
            onToggle: props.onToggleReasoning,
          }),
        )
      }

      var body = message.text || ''
      if (body.length > 0) {
        children.push(
          h(
            'div',
            { key: 'body', className: 'dsh-sc-answer' },
            h(
              MarkdownBoundary,
              { text: body },
              h(ui.MarkdownText, {
                text: body,
                streaming: message.status === 'streaming',
                variant: 'body',
                labels: MARKDOWN_LABELS,
              }),
            ),
          ),
        )
      } else if (message.status === 'streaming') {
        children.push(h('div', { key: 'waiting', className: 'dsh-sc-metaRow' }, h(ui.TextShimmer, { active: true }, '正在生成')))
      }

      if (message.status === 'error') {
        var failure = message.error || {}
        // The message the host composed is already the actionable one; the raw
        // provider code stays in the tooltip instead of being shown to a reader
        // who cannot act on a string like `RATE_LIMIT`.
        children.push(
          h(
            'div',
            {
              key: 'error',
              className: 'dsh-sc-metaRow dsh-sc-metaError',
              ...(failure.code ? { title: '错误码：' + failure.code } : {}),
            },
            h('span', { className: 'dsh-sc-alertIcon' }, renderIcon(ui.icons.warning, 14)),
            h('span', null, failure.message || '生成失败'),
          ),
        )
      } else if (message.status === 'aborted') {
        children.push(h('div', { key: 'aborted', className: 'dsh-sc-metaRow' }, '已停止'))
      }

      // The turn's tally, on one meta line under the answer: what it cost in
      // tokens and how long the reader waited for it. Either half can be
      // missing — a provider that reports no usage, a transcript stored before
      // the host kept its clock — so the line renders whatever is known, and
      // the elapsed half waits until the turn has actually stopped.
      var tally = []
      if (message.usage && typeof message.usage.inputTokens === 'number') {
        tally.push('输入 ' + (message.usage.inputTokens || 0) + ' · 输出 ' + (message.usage.outputTokens || 0) + ' tokens')
      }
      if (message.status !== 'streaming') {
        var elapsed = durationText(turnDuration(message, props.startedAt))
        if (elapsed !== '') tally.push('耗时 ' + elapsed)
      }

      // An answer that has stopped arriving is worth copying — a stopped turn
      // included, since its partial text is still what the reader sees. One
      // still streaming is not: the text is about to change under the cursor.
      // The button rides at the end of the tally rather than on a line of its
      // own, so a settled answer costs one row of chrome instead of two; a turn
      // with no numbers to show still gets the button, alone on that row.
      var copy = body.length > 0 && message.status !== 'streaming' ? h(CopyAction, { text: body }) : null
      if (tally.length > 0 || copy !== null) {
        children.push(
          h(
            'div',
            { key: 'usage', className: 'dsh-sc-metaRow dsh-sc-tallyRow', 'data-dsh-sc': 'tally' },
            tally.length > 0 ? h('span', { 'data-dsh-sc': 'tally-text' }, tally.join(' · ')) : null,
            copy,
          ),
        )
      }

      return h('div', { className: 'dsh-sc-msg dsh-sc-assistant', 'data-dsh-sc': 'message-assistant' }, children)
    }

    /**
     * The one hover action under a settled answer: put its text on the
     * clipboard, and say so for a moment.
     *
     * It is drawn at the end of the turn's tally line rather than under it, so
     * the caller owns the row; this component brings only the button and the
     * hover behaviour around it.
     *
     * @param props - `text`, the exact markdown source to copy.
     */
    function CopyAction(props) {
      var copied = React.useState(false)
      var done = copied[0]
      var setDone = copied[1]
      var timer = React.useRef(null)

      React.useEffect(
        () => () => {
          if (timer.current !== null) clearTimeout(timer.current)
        },
        [],
      )

      return h(
        'div',
        { className: 'dsh-sc-actions' },
        h(
          ui.Tooltip,
          { label: done ? '已复制' : '复制', side: 'top' },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-sc-action',
              'data-dsh-sc': 'copy',
              'aria-label': '复制这条回答',
              onClick: () => {
                // The kit's clipboard helper may throw synchronously, reject,
                // or answer false; all three mean the same thing to the reader,
                // so none of them may escape the click handler.
                try {
                  Promise.resolve(ui.writeClipboard(props.text))
                    .then((ok) => {
                      if (ok !== true) return
                      setDone(true)
                      if (timer.current !== null) clearTimeout(timer.current)
                      timer.current = setTimeout(() => setDone(false), 1600)
                    })
                    .catch(() => {})
                } catch {
                  // Same failure as a rejected write; the button simply does
                  // not claim the copy succeeded.
                }
              },
            },
            renderIcon(done ? ui.icons.check : ui.icons.copy, 14),
            done ? '已复制' : null,
          ),
        ),
      )
    }

/**
     * The model picker: an anchored card above the composer's model chip.
     *
     * The card is deliberately a *card* and not the kit's menu: the catalog
     * needs room for groups, badges and context, and the reasoning effort is
     * not part of it — the 深度思考 chip in the toolbar owns the levels, so
     * picking a model and tuning its thinking are two gestures, not a sideways
     * submenu.
     *
     * The card hugs its content (max-content width, right-aligned to the
     * chip), closes on Escape, an outside pointer, or a pick.
     *
     * @param props - `tabState`, `open` and `onClose`.
     */
    function ModelPicker(props) {
      var state = useTabState(props.tabState)
      var catalog = state.catalog
      var groups = (catalog && catalog.groups) || []
      var failures = (catalog && catalog.failures) || []
      var current = modelEntry(catalog, state.provider, state.model)
      var cardRef = React.useRef(null)
      var anchorRef = React.useRef(null)

      /**
       * Adopt a model. The reasoning effort starts at the highest level the
       * model declares — the catalog lists efforts weakest first — and the
       * effort chip beside the selector can lower it afterwards.
       */
      var choose = (providerId, entry) => {
        var effort = ''
        if (entry.reasoning && entry.reasoning.efforts.length > 0) {
          effort = entry.reasoning.efforts[entry.reasoning.efforts.length - 1].id
        }
        var selection = { provider: providerId, model: entry.id, reasoningEffort: effort }
        rememberSelection(selection)
        props.tabState.set(selection)
        if (state.conversation !== null) {
          patchConversation(state.conversation.id, selection).catch(() => {
            // The next turn re-sends the selection, so a failed patch only
            // costs the "remembered across reload" part.
          })
        }
      }

      /** Move focus among the card's rows; the card is a dialog in a popover. */
      var moveRowFocus = (event) => {
        var key = event.key
        if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
        var card = cardRef.current
        if (card === null || typeof card.querySelectorAll !== 'function') return
        var options = Array.prototype.slice.call(card.querySelectorAll('[data-dsh-sc="model-row"]'))
        if (options.length === 0) return
        event.preventDefault()
        var at = options.indexOf(event.target)
        var next
        if (key === 'Home') next = 0
        else if (key === 'End') next = options.length - 1
        else if (key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % options.length
        else next = at <= 0 ? options.length - 1 : at - 1
        if (typeof options[next].focus === 'function') options[next].focus()
      }

      // Outside pointer or Escape closes the card, without swallowing either
      // for the rest of the page.
      React.useEffect(() => {
        if (props.open !== true) return undefined
        var onPointer = (event) => {
          var target = event.target
          for (var edge of [cardRef.current, anchorRef.current]) {
            if (edge !== null && (edge === target || edge.contains(target))) return
          }
          props.onClose()
        }
        var onKey = (event) => {
          if (event.key !== 'Escape') return
          event.stopPropagation()
          props.onClose()
          restoreAnchorFocus()
        }
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey, true)
        // Opening the card moves focus into it, so a keyboard reader can pick a
        // model without Tab-walking the whole composer.
        var card = cardRef.current
        if (card !== null && typeof card.querySelector === 'function') {
          var first = card.querySelector('[data-dsh-sc="model-row"]')
          if (first !== null && typeof first.focus === 'function') first.focus()
        }
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [props.open])

      /** Put focus back on the chip that opened the card. */
      var restoreAnchorFocus = () => {
        var anchor = anchorRef.current
        if (anchor !== null && typeof anchor.focus === 'function') anchor.focus()
      }

      var rows = []
      if (typeof props.catalogError === 'string' && props.catalogError.length > 0) {
        rows.push(
          h(
            'div',
            { className: 'dsh-sc-pickerEmpty dsh-sc-metaError', key: 'catalog-error', 'data-dsh-sc': 'catalog-error' },
            '模型目录刷新失败：' + props.catalogError,
          ),
        )
      }
      for (const group of groups) {
        rows.push(
          h(
            'div',
            { className: 'dsh-sc-pickerGroup', key: 'group:' + group.id, 'data-dsh-sc': 'model-group' },
            h('span', { className: 'dsh-sc-pickerGroupDot', 'aria-hidden': 'true' }),
            group.name || group.id,
          ),
        )
        for (const entry of group.models) {
          var active = state.provider === group.id && state.model === entry.id
          rows.push(
            h(
              'button',
              {
                type: 'button',
                key: 'model:' + group.id + '/' + entry.id,
                className: 'dsh-sc-pickerRow' + (active ? ' dsh-sc-pickerRowActive' : ''),
                'data-dsh-sc': 'model-row',
                'aria-current': active ? 'true' : undefined,
                onClick: () => {
                  choose(group.id, entry)
                  props.onClose()
                  if (typeof props.onSelected === 'function') props.onSelected()
                },
              },
              h(
                'span',
                { className: 'dsh-sc-rowMain' },
                h('span', { className: 'dsh-sc-pickerName' }, entry.name || entry.id),
                h(
                  'span',
                  { className: 'dsh-sc-pickerId' },
                  entry.id + (entry.contextWindow ? ' · 上下文 ' + Math.round(entry.contextWindow / 1000) + 'k' : ''),
                ),
              ),
              entry.image ? h('span', { className: 'dsh-sc-badge' }, '图片') : null,
              active ? h('span', { className: 'dsh-sc-pickerCheck' }, renderIcon(ui.icons.check, 14)) : null,
            ),
          )
        }
      }
      for (const failure of failures) {
        rows.push(h('div', { className: 'dsh-sc-pickerEmpty', key: 'failure:' + failure.id }, failure.name + '：' + failure.message))
      }
      if (rows.length === 0) {
        rows.push(h('div', { className: 'dsh-sc-pickerEmpty', key: 'none' }, '这台部署没有注册任何可用的模型供应商。'))
      }

      var chip = h(
        'button',
        {
          ref: anchorRef,
          type: 'button',
          className: 'dsh-sc-modelButton',
          title: '选择模型',
          'data-dsh-sc': 'model-button',
          'aria-haspopup': 'dialog',
          'aria-expanded': props.open === true,
          onClick: () => props.tabState.set({ menu: props.open ? '' : 'models' }),
        },
        renderIcon(ui.icons.sparkle, 14),
        h('span', { className: 'dsh-sc-modelName' }, current !== null && current.name ? current.name : state.model || '选择模型'),
        h('span', { className: 'dsh-sc-titleChevron' }, renderIcon(ui.icons.chevronDown, 14)),
      )

      return h(
        React.Fragment,
        null,
        chip,
        props.open === true
          ? h(
              'div',
              {
                ref: cardRef,
                className: 'dsh-sc-picker',
                'data-dsh-sc': 'model-picker',
                role: 'dialog',
                'aria-label': '选择模型',
                onPointerDown: (event) => event.stopPropagation(),
                onKeyDown: moveRowFocus,
              },
              h(
                'div',
                { className: 'dsh-sc-pickerHead' },
                h('span', { className: 'dsh-sc-pickerTitle' }, '选择模型'),
                h(IconButton, {
                  label: '刷新模型列表',
                  icon: ui.icons.refresh,
                  'data-dsh-sc': 'picker-refresh',
                  onClick: () => {
                    fetchCatalog()
                      .then((catalogValue) =>
                        props.tabState.set({
                          catalog: catalogValue,
                          catalogError: '',
                          catalogSearch: catalogValue.search === true,
                          catalogChecked: true,
                        }),
                      )
                      .catch((error) => props.tabState.set({ catalogError: String((error && error.message) || error) }))
                  },
                }),
              ),
              h('div', { className: 'dsh-sc-pickerBody' }, rows),
            )
          : null,
      )
    }

    /**
     * The 深度思考 chip in the composer's left group.
     *
     * The chat web puts its DeepThink switch beside the attach button, so the
     * effort lives there too — a capsule that reads as on (the chosen model
     * thinks) and opens a plain vertical list of levels. A model that declares
     * no efforts has no chip at all.
     *
     * @param props - `tabState`, `open` and `onClose`.
     */
    function EffortMenu(props) {
      var state = useTabState(props.tabState)
      var catalog = state.catalog
      var current = modelEntry(catalog, state.provider, state.model)
      if (current === null || !current.reasoning || current.reasoning.efforts.length === 0) return null

      var efforts = current.reasoning.efforts
      /** The shown level: the stored one, else the strongest (the default). */
      var effective = efforts.some((effort) => effort.id === state.reasoningEffort)
        ? state.reasoningEffort
        : efforts[efforts.length - 1].id
      var labelEntry = efforts.find((effort) => effort.id === effective)
      var label = labelEntry ? labelEntry.name || labelEntry.id : ''
      // The strongest level is what a freshly picked reasoning model starts at,
      // so naming it would be noise; a lowered level is worth showing.
      var lowered = effective !== efforts[efforts.length - 1].id

      var anchor = h(
        ui.Pill,
        {
          active: true,
          className: 'dsh-sc-chip dsh-sc-chipOn dsh-sc-effortChip',
          title: '深度思考：先思考后回答，解决推理问题（点击选择等级）',
          'data-dsh-sc': 'effort-button',
          'aria-haspopup': 'menu',
          'aria-expanded': props.open === true,
          onClick: () => props.tabState.set({ menu: props.open ? '' : 'efforts' }),
        },
        renderIcon(ui.icons.think, 14),
        h('span', { className: 'dsh-sc-modelName' }, lowered ? '深度思考 · ' + label : '深度思考'),
        h('span', { className: 'dsh-sc-titleChevron' }, renderIcon(ui.icons.chevronDown, 14)),
      )

      return h(ui.Menu, {
        open: props.open === true,
        anchor: anchor,
        className: 'dsh-sc-effortAnchor',
        listClassName: 'dsh-sc-menuList',
        items: efforts.map((effort) => ({ id: effort.id, label: effort.name || effort.id })),
        selectedId: effective,
        align: 'start',
        side: 'top',
        portal: true,
        compact: true,
        onClose: props.onClose,
        onSelect: (id) => {
          props.tabState.set({ reasoningEffort: id })
          rememberSelection({ provider: state.provider, model: state.model, reasoningEffort: id })
          if (state.conversation !== null) {
            patchConversation(state.conversation.id, { reasoningEffort: id }).catch(() => {})
          }
          props.onClose()
          if (typeof props.onSelected === 'function') props.onSelected()
        },
      })
    }

    /**
     * The conversation switcher: every stored conversation, searchable and
     * grouped by when it was last touched, with rename and delete on any row.
     *
     * A dropdown of `title · time` rows stops working once there are thirty of
     * them: the rows look alike, nothing says what the conversation was about,
     * and the only row that could be acted on was the one already open. So this
     * is the same *card* the model picker draws rather than the kit's menu — it
     * needs a search field, group headings, a second line of text per row and
     * per-row actions, none of which a menu item carries.
     *
     * @param props - `state`, `tabState`, `onClose` and `onOpenConversation`.
     */
    function ConversationMenu(props) {
      var state = useTabState(props.tabState)
      var rows = state.conversations
      var open = props.open === true
      var cardRef = React.useRef(null)
      var anchorRef = React.useRef(null)
      var searchRef = React.useRef(null)
      var renameRef = React.useRef(null)

      var querySlot = React.useState('')
      var query = querySlot[0]
      var setQuery = querySlot[1]
      // `{ id, title, draft }` while one row is being renamed in place.
      var renameSlot = React.useState(null)
      var renaming = renameSlot[0]
      var setRenaming = renameSlot[1]
      // The id of the one row whose delete button a first click armed.
      var confirmSlot = React.useState('')
      var confirmingId = confirmSlot[0]
      var setConfirmingId = confirmSlot[1]
      var busySlot = React.useState(false)
      var busy = busySlot[0]
      var setBusy = busySlot[1]

      /** Re-read the list after a mutation, and hand it back to the caller. */
      var refresh = async () => {
        var listed = await fetchConversations().catch(() => ({ conversations: [] }))
        var next = listed.conversations || []
        props.tabState.set({ conversations: next })
        return next
      }

      /** Whether this row is the conversation this tab is showing. */
      var isCurrent = (row) =>
        state.conversation !== null && state.conversation.id === row.id

      /**
       * After removing the conversation on screen, open the next one — or make
       * a new one, since `''` is this plugin's word for "nothing to resume".
       */
      var settleAfterRemoval = async (removedCurrent, remaining) => {
        if (!removedCurrent) return
        await props.onOpenConversation(remaining.length > 0 ? remaining[0].id : '')
      }

      /** Commit the in-place rename, or drop it when nothing actually changed. */
      var commitRename = async () => {
        var target = renaming
        if (target === null) return
        setRenaming(null)
        var title = String(target.draft === undefined ? target.title : target.draft)
          .replace(/\s+/g, ' ')
          .trim()
        if (title === '' || title === target.title) return
        setBusy(true)
        try {
          await patchConversation(target.id, { title: title })
          if (isCurrent(target)) {
            props.tabState.set({ conversation: Object.assign({}, state.conversation, { title: title }) })
          }
          await refresh()
        } catch (error) {
          props.tabState.set({ error: '改名失败：' + String((error && error.message) || error) })
        } finally {
          setBusy(false)
        }
      }

      /**
       * Remove one conversation. The first click only arms the row: the host
       * deletes the JSON, and a stray click on a row you meant to open should
       * not cost you the conversation.
       */
      var removeRow = async (row) => {
        if (confirmingId !== row.id) {
          setConfirmingId(row.id)
          return
        }
        setConfirmingId('')
        setBusy(true)
        var removedCurrent = isCurrent(row)
        if (removedCurrent) abandonTurn(props.tabState)
        try {
          await deleteConversation(row.id)
        } catch (error) {
          // A conversation that is already gone is the desired end state;
          // anything else is worth saying rather than swallowing.
          if (!/会话不存在/.test(String((error && error.message) || error))) {
            setBusy(false)
            props.tabState.set({ error: '删除会话失败：' + String((error && error.message) || error) })
            return
          }
        }
        var remaining = await refresh()
        setBusy(false)
        await settleAfterRemoval(removedCurrent, remaining)
      }

      /** Drop every conversation that never got a message. */
      var clearEmpty = async () => {
        var empties = rows.filter((row) => (row.messageCount || 0) === 0)
        if (empties.length === 0) return
        setBusy(true)
        var removedCurrent = false
        for (const row of empties) {
          if (isCurrent(row)) {
            abandonTurn(props.tabState)
            removedCurrent = true
          }
          // One failure must not abandon the rest of the sweep.
          await deleteConversation(row.id).catch(() => {})
        }
        var remaining = await refresh()
        setBusy(false)
        await settleAfterRemoval(removedCurrent, remaining)
      }

      // Closing the panel drops whatever was half-typed in it, including an
      // armed delete, so reopening never starts in a destructive state.
      React.useEffect(() => {
        if (open) return
        setQuery('')
        setRenaming(null)
        setConfirmingId('')
      }, [open])
      // Opening it puts the cursor where the reader is going to type anyway.
      React.useEffect(() => {
        if (!open) return
        var node = searchRef.current
        if (node !== null && typeof node.focus === 'function') node.focus()
      }, [open])
      // A row being renamed takes the focus from the search field.
      React.useEffect(() => {
        if (renaming === null) return
        var node = renameRef.current
        if (node === null || typeof node.focus !== 'function') return
        node.focus()
        if (typeof node.select === 'function') node.select()
      }, [renaming === null ? '' : renaming.id])
      // An outside pointer closes the panel. Escape closes it too, but unwinds
      // one layer at a time first: an armed delete, then an in-place rename.
      React.useEffect(() => {
        if (!open) return undefined
        var onPointer = (event) => {
          var target = event.target
          for (var edge of [cardRef.current, anchorRef.current]) {
            if (edge !== null && (edge === target || edge.contains(target))) return
          }
          props.onClose()
        }
        var onKey = (event) => {
          if (event.key !== 'Escape') return
          if (renaming !== null) {
            event.stopPropagation()
            setRenaming(null)
            return
          }
          if (confirmingId !== '') {
            event.stopPropagation()
            setConfirmingId('')
            return
          }
          props.onClose()
        }
        var doc = typeof document !== 'undefined' ? document : null
        if (doc !== null && typeof doc.addEventListener === 'function') {
          doc.addEventListener('pointerdown', onPointer, true)
          doc.addEventListener('keydown', onKey, true)
        }
        return () => {
          if (doc !== null && typeof doc.removeEventListener === 'function') {
            doc.removeEventListener('pointerdown', onPointer, true)
            doc.removeEventListener('keydown', onKey, true)
          }
        }
      }, [open, renaming === null ? '' : renaming.id, confirmingId])

      /** Move focus among the rows; the panel is a dialog in a popover. */
      var moveRowFocus = (event) => {
        var key = event.key
        if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
        // The rename field keeps its arrows for the text cursor; the search box
        // does not, because ArrowDown from there is how the list is reached.
        var target = event.target
        if (target !== null && typeof target.getAttribute === 'function'
          && target.getAttribute('data-dsh-sc') === 'conversation-rename') return
        var card = cardRef.current
        if (card === null || typeof card.querySelectorAll !== 'function') return
        var options = Array.prototype.slice.call(card.querySelectorAll('[data-dsh-sc="conversation-row"]'))
        if (options.length === 0) return
        event.preventDefault()
        var at = options.indexOf(event.target)
        var next
        if (key === 'Home') next = 0
        else if (key === 'End') next = options.length - 1
        else if (key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % options.length
        else next = at <= 0 ? options.length - 1 : at - 1
        if (typeof options[next].focus === 'function') options[next].focus()
      }

      // Filter first, then group what survived: an empty heading over a
      // filtered-out group would read as a bug.
      var needle = query.trim().toLowerCase()
      var shown = rows.filter((row) => {
        if (needle === '') return true
        var haystack = String(row.title || '新对话') + ' ' + String(row.preview || '')
        return haystack.toLowerCase().indexOf(needle) >= 0
      })
      var groups = []
      var now = Date.now()
      for (const row of shown) {
        var bucket = dayBucket(row.updatedAt, now)
        var last = groups[groups.length - 1]
        if (last === undefined || last.key !== bucket.key) {
          groups.push({ key: bucket.key, label: bucket.label, rows: [] })
        }
        groups[groups.length - 1].rows.push(row)
      }
      var emptyCount = rows.filter((row) => (row.messageCount || 0) === 0).length

      var rowNodes = []
      for (const group of groups) {
        rowNodes.push(
          h(
            'div',
            { className: 'dsh-sc-pickerGroup', key: 'group:' + group.key },
            h('span', { className: 'dsh-sc-pickerGroupDot' }),
            group.label,
          ),
        )
        for (const row of group.rows) {
          var active = isCurrent(row)
          var armed = confirmingId === row.id
          var editing = renaming !== null && renaming.id === row.id
          // One line per record: the excerpt that used to be a second line, and
          // the full stamp the row abbreviates, stay one hover away.
          var tooltip = [row.preview || (row.messageCount ? '' : '还没有消息'), formatStamp(row.updatedAt)]
            .filter((part) => part !== '')
            .join('\n')
          rowNodes.push(
            h(
              'div',
              {
                className: 'dsh-sc-convRow',
                key: 'row:' + row.id,
                'data-dsh-sc': 'conversation-item',
                'data-conversation-id': row.id,
              },
              editing
                ? h('input', {
                    ref: renameRef,
                    className: 'dsh-sc-convRename',
                    type: 'text',
                    value: renaming.draft,
                    'data-dsh-sc': 'conversation-rename',
                    'aria-label': '重命名会话',
                    onChange: (event) =>
                      setRenaming({ id: row.id, title: row.title, draft: event.target.value }),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        setRenaming(null)
                      }
                    },
                    onBlur: () => commitRename(),
                  })
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-sc-pickerRow' + (active ? ' dsh-sc-pickerRowActive' : ''),
                      'data-dsh-sc': 'conversation-row',
                      'data-conversation-id': row.id,
                      'aria-current': active ? 'true' : undefined,
                      title: tooltip !== '' ? tooltip : undefined,
                      onClick: () => {
                        props.onClose()
                        if (active) return undefined
                        return props.onOpenConversation(row.id)
                      },
                    },
                    h('span', { className: 'dsh-sc-pickerName' }, row.title || '新对话'),
                    h('span', { className: 'dsh-sc-menuNote' }, formatTime(row.updatedAt)),
                  ),
              editing
                ? null
                : h(
                    'span',
                    { className: 'dsh-sc-convActions' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-sc-convAction',
                        'data-dsh-sc': 'conversation-rename-button',
                        title: '重命名',
                        disabled: busy,
                        onClick: () => setRenaming({ id: row.id, title: row.title, draft: row.title || '' }),
                      },
                      '改名',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-sc-convAction dsh-sc-convActionDanger',
                        'data-dsh-sc': 'conversation-delete-button',
                        title: armed ? '再点一次删除' : '删除',
                        'aria-label': armed ? '再点一次确认删除' : '删除会话',
                        disabled: busy,
                        onClick: () => removeRow(row),
                      },
                      armed ? '确认' : renderIcon(ui.icons.trash, 12),
                    ),
                  ),
            ),
          )
        }
      }
      if (rowNodes.length === 0) {
        rowNodes.push(
          h(
            'div',
            { className: 'dsh-sc-pickerEmpty', key: 'none' },
            needle === '' ? '还没有会话' : '没有匹配「' + query.trim() + '」的会话',
          ),
        )
      }

      var title = state.conversation === null ? TAB_TITLE : state.conversation.title || '新对话'
      return h(
        'div',
        { className: 'dsh-sc-convAnchor', ref: anchorRef },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-sc-titleButton',
            title: '对话记录',
            'data-dsh-sc': 'conversation-button',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            onClick: () => props.tabState.set({ menu: open ? '' : 'conversations' }),
          },
          renderIcon(ui.icons.list, 14),
          h('span', { className: 'dsh-sc-titleText' }, title),
          h('span', { className: 'dsh-sc-titleChevron' }, renderIcon(ui.icons.chevronDown, 14)),
        ),
        open
          ? h(
              'div',
              {
                ref: cardRef,
                className: 'dsh-sc-picker dsh-sc-convPanel',
                'data-dsh-sc': 'conversation-panel',
                role: 'dialog',
                'aria-label': '对话记录',
                onPointerDown: (event) => event.stopPropagation(),
                onKeyDown: moveRowFocus,
              },
              // A label, so a click on the count or the icon lands in the field
              // instead of doing nothing beside it.
              h(
                'label',
                { className: 'dsh-sc-convSearch' },
                h('span', { className: 'dsh-sc-convSearchIcon' }, renderIcon(ui.icons.search, 14)),
                h('input', {
                  ref: searchRef,
                  className: 'dsh-sc-convSearchInput',
                  type: 'search',
                  'data-dsh-sc': 'conversation-search',
                  placeholder: '搜索标题或内容',
                  value: query,
                  'aria-label': '搜索对话',
                  onChange: (event) => setQuery(event.target.value),
                }),
                // No title row: the card hangs off a button that already reads
                // 对话记录, so the count rides at the end of the search box.
                h('span', { className: 'dsh-sc-convCount' }, shown.length + ' 个'),
              ),
              h('div', { className: 'dsh-sc-pickerBody' }, rowNodes),
              h(
                'div',
                { className: 'dsh-sc-convFoot' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-sc-convFootButton',
                    'data-dsh-sc': 'conversation-new',
                    disabled: busy,
                    onClick: () => {
                      props.onClose()
                      return props.onOpenConversation('')
                    },
                  },
                  renderIcon(ui.icons.plus, 14),
                  '新建会话',
                ),
                emptyCount > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-sc-convFootButton dsh-sc-convFootButtonQuiet',
                        'data-dsh-sc': 'conversation-clear-empty',
                        title: '删除所有还没有消息的会话',
                        disabled: busy,
                        onClick: clearEmpty,
                      },
                      '清空 ' + emptyCount + ' 个空会话',
                    )
                  : null,
              ),
            )
          : null,
      )
    }

    /**
     * The tab body: header, transcript, composer, and the two dropdown menus.
     *
     * @param props - the slot props; `useTabInfo` comes from the sidebar seat.
     */
    function ChatBody(props) {
      var info = props.useTabInfo()
      var tabId = info.tab.id
      var state = stateOf(tabId)
      var current = useTabState(state)
      var scrollRef = React.useRef(null)
      var rootRef = React.useRef(null)
      var inputRef = React.useRef(null)
      var fileRef = React.useRef(null)
      var focused = React.useState(false)
      var inputFocused = focused[0]
      var setInputFocused = focused[1]
      var drag = React.useState(false)
      var dropping = drag[0]
      var setDropping = drag[1]
      var reasoning = React.useState({})
      var openReasoning = reasoning[0]
      var setOpenReasoning = reasoning[1]
      var toolRow = React.useState({})
      var openTool = toolRow[0]
      var setOpenTool = toolRow[1]

      // Attach once per tab, not once per mounted copy: the shell can keep two
      // bodies of this tab alive at once, and they share one state.
      React.useEffect(() => {
        mountTab(state)
        return () => {
          unmountTab(state)
        }
      }, [state])

      // Follow the conversation while it grows, unless the user scrolled up.
      React.useEffect(() => {
        var node = scrollRef.current
        if (node === null) return
        if (current.atBottom) node.scrollTop = node.scrollHeight
      })

      var messages = current.conversation === null ? [] : current.conversation.messages || []
      // While an image is still uploading it is part of the message being
      // written; sending now would post the text and silently leave the image
      // behind in the composer. A loading tab is not ready to answer either.
      var canSend =
        current.status === 'ready' &&
        !current.streaming &&
        current.uploading === 0 &&
        (current.draft.trim().length > 0 || current.pending.length > 0)
      // `atBottom` flips false when the reader scrolls up, so the transcript
      // offers a way back down instead of pinning them there.
      var showJump = messages.length > 0 && !current.atBottom
      var closeMenu = () => state.set({ menu: '' })
      // Which dropdown this instance may draw. The selection lives on the shared
      // tab state, so every mounted copy of this tab sees it; only the copy that
      // is actually on screen gets to paint the floating layer (see
      // `isOnScreen`).
      var onScreen = useOnScreen(rootRef, current.menu !== '')
      var openMenu = onScreen ? current.menu : ''

      /** Add picked files to the composer. */
      var addFiles = async (files) => {
        var images = Array.from(files).filter((file) => IMAGE_TYPES.indexOf(file.type) >= 0)
        if (images.length === 0) {
          if (files.length > 0) state.set({ error: '只支持 PNG / JPEG / WebP / GIF 图片' })
          return
        }
        // Count from the store rather than this render's snapshot: two pastes
        // in a row must not report one upload where there are two.
        state.set({ uploading: Math.max(0, state.get().uploading) + images.length, error: '' })
        for (const file of images) {
          var previewUrl = ''
          try {
            previewUrl = URL.createObjectURL(file)
            var record = await uploadAttachment(file)
            var latest = state.get()
            state.set({
              pending: latest.pending.concat([Object.assign({}, record, { previewUrl: previewUrl })]),
              uploading: Math.max(0, latest.uploading - 1),
            })
          } catch (error) {
            if (previewUrl !== '') URL.revokeObjectURL(previewUrl)
            var now = state.get()
            state.set({ uploading: Math.max(0, now.uploading - 1), error: '图片上传失败：' + String((error && error.message) || error) })
          }
        }
        if (inputRef.current !== null) inputRef.current.focus()
      }

      /** Remove one pending attachment. */
      var removePending = (id) => {
        var kept = []
        for (const item of state.get().pending) {
          if (item.id === id) {
            releasePreview(item)
            continue
          }
          kept.push(item)
        }
        state.set({ pending: kept })
      }

      /** Grow the textarea to its content, up to the stylesheet's cap. */
      var resize = () => {
        var node = inputRef.current
        if (node === null) return
        node.style.height = 'auto'
        node.style.height = Math.min(node.scrollHeight, 180) + 'px'
      }

      // Keep the box sized to the draft. Sending empties the draft from outside
      // the textarea's `onChange`, so without this the composer would stay as
      // tall as the longest message ever typed in it.
      React.useEffect(() => {
        resize()
      }, [current.draft])

      var alerts = []
      if (current.error) {
        alerts.push(
          h(
            'div',
            { className: 'dsh-sc-alert dsh-sc-alertError', key: 'error', role: 'alert' },
            h('span', { className: 'dsh-sc-alertIcon' }, renderIcon(ui.icons.warning, 14)),
            h('span', { className: 'dsh-sc-alertText' }, current.error),
            h(IconButton, {
              label: '关闭提示',
              icon: ui.icons.close,
              className: 'dsh-sc-alertClose',
              'data-dsh-sc': 'dismiss-error',
              onClick: () => state.set({ error: '' }),
            }),
          ),
        )
      }
      if (current.notice) {
        alerts.push(
          h(
            'div',
            { className: 'dsh-sc-alert dsh-sc-alertNotice', key: 'notice', role: 'status' },
            h('span', { className: 'dsh-sc-alertIcon' }, renderIcon(ui.icons.warning, 14)),
            h('span', { className: 'dsh-sc-alertText' }, current.notice),
            h(IconButton, {
              label: '关闭提示',
              icon: ui.icons.close,
              className: 'dsh-sc-alertClose',
              'data-dsh-sc': 'dismiss-notice',
              onClick: () => state.set({ notice: '' }),
            }),
          ),
        )
      }

      var transcript =
        current.status === 'loading'
          ? h('div', { className: 'dsh-sc-hero' }, h(ui.TextShimmer, { active: true }, '正在载入'))
          : messages.length === 0
            ? h(
                'div',
                { className: 'dsh-sc-hero', 'data-dsh-sc': 'empty' },
                h('span', { className: 'dsh-sc-heroMark' }, h(ui.FishLogo, { size: 44 })),
                h('div', { className: 'dsh-sc-heroTitle' }, '今天有什么可以帮到你？'),
                h(
                  'div',
                  { className: 'dsh-sc-heroHint' },
                  '这个窗口不绑定工作目录，图片会存进系统临时文件夹。',
                ),
              )
            : messages.map((message, index) =>
                h(MessageRow, {
                  key: message.id,
                  message: message,
                  startedAt: turnStartedAt(messages, index),
                  openReasoning: openReasoning[message.id] === true,
                  onToggleReasoning: () =>
                    setOpenReasoning(Object.assign({}, openReasoning, { [message.id]: !(openReasoning[message.id] === true) })),
                  openTool: openTool[message.id] || '',
                  onToggleTool: (rowId) =>
                    setOpenTool(Object.assign({}, openTool, { [message.id]: openTool[message.id] === rowId ? '' : rowId })),
                }),
              )

      var composer = h(
        'div',
        { className: 'dsh-sc-composer' },
        h(
          'div',
          {
            className:
              'dsh-sc-card' +
              (inputFocused ? ' dsh-sc-cardFocused' : '') +
              (dropping ? ' dsh-sc-cardDropping' : '') +
              (current.pending.length > 0 ? ' dsh-sc-cardAttached' : ''),
          },
          current.pending.length > 0
            ? h(AttachmentStrip, { attachments: current.pending, onRemove: removePending })
            : null,
          h('textarea', {
            ref: inputRef,
            className: 'dsh-sc-input',
            'data-dsh-sc': 'composer-input',
            rows: 1,
            placeholder: '给 DeepSeek 发送消息',
            'aria-label': '给 DeepSeek 发送消息',
            value: current.draft,
            onFocus: () => setInputFocused(true),
            onBlur: () => setInputFocused(false),
            onChange: (event) => {
              state.set({ draft: event.target.value })
              resize()
            },
            onPaste: (event) => {
              var items = event.clipboardData ? event.clipboardData.items : null
              if (!items) return
              var files = []
              for (var index = 0; index < items.length; index += 1) {
                if (items[index].kind !== 'file') continue
                var file = items[index].getAsFile()
                if (file && IMAGE_TYPES.indexOf(file.type) >= 0) files.push(file)
              }
              if (files.length === 0) return
              event.preventDefault()
              addFiles(files)
            },
            onKeyDown: (event) => {
              // `229` is the legacy keyCode some IMEs send while a candidate is
              // being committed; treating it as "still composing" keeps the
              // Enter that confirms a Chinese candidate from sending the draft.
              var composing =
                (event.nativeEvent && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) ||
                event.keyCode === 229
              if (event.key !== 'Enter' || event.shiftKey || composing) return
              event.preventDefault()
              if (canSend) sendDraft(state)
            },
          }),
          h(
            'div',
            { className: 'dsh-sc-row' },
            h(
              'div',
              { className: 'dsh-sc-tools' },
              h(IconButton, {
                label: '上传图片（仅识别文字与画面）',
                icon: ui.icons.paperclip,
                className: 'dsh-sc-add',
                'data-dsh-sc': 'attach',
                disabled: current.streaming,
                onClick: () => fileRef.current && fileRef.current.click(),
              }),
              h(EffortMenu, {
                tabState: state,
                open: openMenu === 'efforts',
                onClose: closeMenu,
                onSelected: () => {
                  if (inputRef.current !== null) inputRef.current.focus()
                },
              }),
              // A labelled chip, not an icon: the chat web names its two
              // switches, and "联网搜索" needs no decoding.
              h(
                ui.Pill,
                {
                  // A chip with no provider behind it is not "on": the
                  // effective capability is what the state should read.
                  active: current.searchOn === true && current.catalogSearch === true,
                  // The kit's own `active` prop styles an internal class only;
                  // this plugin's on-palette hangs off this class, so it has to
                  // track the state or a click would change nothing visible.
                  className:
                    'dsh-sc-chip' +
                    (current.searchOn === true && current.catalogSearch === true ? ' dsh-sc-chipOn' : '') +
                    (current.catalogSearch === true ? '' : ' dsh-sc-chipUnavailable'),
                  'data-dsh-sc': 'search-toggle',
                  'aria-pressed': current.searchOn === true && current.catalogSearch === true,
                  title: !current.catalogSearch
                    ? '本次部署没有挂载联网搜索能力（点击重新检测）'
                    : current.searchOn
                      ? '联网搜索：已开启，按需搜索网页（点击关闭）'
                      : '联网搜索：已关闭（点击开启）',
                  onClick: () => {
                    if (current.catalogSearch !== true) {
                      // The host answers `search` per request, so a tab opened
                      // before the web provider was mounted can hold a stale
                      // "no capability". A click is a natural moment to re-ask.
                      state.set({ catalogChecked: false })
                      ensureCatalog(state)
                        .then((catalog) => {
                          state.set({
                            notice:
                              catalog.search === true
                                ? '联网搜索能力已恢复'
                                : '本次部署没有挂载联网搜索能力',
                          })
                        })
                        .catch(() => state.set({ notice: '模型目录暂时不可用，请稍后再试' }))
                      return
                    }
                    var next = state.get().searchOn !== true
                    state.set({ searchOn: next })
                    var conversation = state.get().conversation
                    if (conversation !== null) {
                      patchConversation(conversation.id, { search: next }).catch(() => {})
                    }
                  },
                },
                renderIcon(ui.icons.globe, 14),
                '联网搜索',
              ),
            ),
            h('input', {
              ref: fileRef,
              type: 'file',
              accept: IMAGE_TYPES.join(','),
              multiple: true,
              style: { display: 'none' },
              onChange: (event) => {
                if (event.target.files) addFiles(event.target.files)
                event.target.value = ''
              },
            }),
            h(
              'div',
              { className: 'dsh-sc-trailing' },
              current.uploading > 0
                ? h(
                    'span',
                    { className: 'dsh-sc-metaRow', role: 'status' },
                    h(ui.TextShimmer, { active: true }, '正在上传 ' + current.uploading + ' 张图片'),
                  )
                : null,
              h(ModelPicker, {
                tabState: state,
                open: openMenu === 'models',
                onClose: closeMenu,
                catalogError: current.catalogError,
                onSelected: () => {
                  if (inputRef.current !== null) inputRef.current.focus()
                },
              }),
              current.streaming
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-sc-send dsh-sc-stop',
                      title: '停止生成',
                      'aria-label': '停止生成',
                      'data-dsh-sc': 'stop',
                      onClick: () => requestStop(state),
                    },
                    renderIcon(ui.icons.stop, 14),
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsh-sc-send',
                      title: '发送',
                      'aria-label': '发送',
                    'data-dsh-sc': 'send',
                    disabled: !canSend,
                    onClick: () => sendDraft(state),
                  },
                  renderIcon(ui.icons.send, 16),
                ),
            ),
          ),
        ),
        h('div', { className: 'dsh-sc-caveat' }, '内容由 AI 生成，请仔细甄别'),
      )

      return h(
        'div',
        {
          className: 'dsh-sc-root' + (dropping ? ' dsh-sc-dropping' : ''),
          'data-dsh-sidebar-chat': 'body',
          ref: rootRef,
          // The stock composer installs document-level drag listeners that
          // swallow file drops; stopping propagation here keeps a drop aimed at
          // this tab from being taken by the main chat input behind it. The
          // listeners live on the whole tab, not just the composer card, so a
          // file dropped on the transcript lands in the composer too.
          onDragOver: (event) => {
            event.preventDefault()
            event.stopPropagation()
            if (!dropping) setDropping(true)
          },
          onDragLeave: (event) => {
            // `dragleave` also fires when the pointer crosses into a child, so
            // the tab is only un-marked once it has really been left.
            if (event.currentTarget.contains(event.relatedTarget)) return
            setDropping(false)
          },
          onDrop: (event) => {
            event.preventDefault()
            event.stopPropagation()
            setDropping(false)
            if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files)
          },
        },
        h(
          'div',
          { className: 'dsh-sc-header' },
          h(ConversationMenu, {
            tabState: state,
            open: openMenu === 'conversations',
            onClose: closeMenu,
            // `''` means "a new conversation": the menu's own new-conversation
            // row and the post-delete fallback both ask for one that way.
            onOpenConversation: async (id) => {
              closeMenu()
              if (id === '') await newConversation(state)
              else await openConversation(state, id)
              if (inputRef.current !== null) inputRef.current.focus()
            },
          }),
          h(IconButton, {
            label: '新建会话',
            icon: ui.icons.plus,
            'data-dsh-sc': 'new-conversation',
            onClick: async () => {
              closeMenu()
              await newConversation(state)
              if (inputRef.current !== null) inputRef.current.focus()
            },
          }),
        ),
        alerts.length > 0 ? h('div', { className: 'dsh-sc-alerts' }, alerts) : null,
        h(
          'div',
          {
            className: 'dsh-sc-scroll',
            'data-dsh-sc': 'transcript',
            ref: scrollRef,
            // A labelled region, not role="log": a live log region is polite by
            // default, which would have a screen reader read every streaming
            // delta aloud. The transcript is still focusable and scrollable.
            role: 'region',
            'aria-label': '会话内容',
            tabIndex: 0,
            onScroll: (event) => {
              var node = event.target
              // 8px, not a generous slack: a reader who scrolled up even a
              // little means it, and the next delta must not yank them back.
              var atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 8
              if (atBottom !== current.atBottom) state.set({ atBottom: atBottom })
            },
          },
          transcript,
          showJump
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsh-sc-jump',
                  title: '回到底部',
                  'aria-label': '回到底部',
                  'data-dsh-sc': 'jump-to-bottom',
                  onClick: () => {
                    var node = scrollRef.current
                    if (node !== null) node.scrollTop = node.scrollHeight
                    state.set({ atBottom: true })
                  },
                },
                renderIcon(ui.icons.chevronDown, 16),
              )
            : null,
        ),
        composer,
      )
    }

    /**
     * The sidebar chip: the glyph plus the live conversation title.
     * @param props - the title seat's props.
     */
    function ChatTitle(props) {
      var info = props.useTabInfo()
      var state = useTabState(stateOf(info.tab.id))
      var title = state.conversation === null ? TAB_TITLE : state.conversation.title || TAB_TITLE
      return h(
        React.Fragment,
        null,
        h(
          'span',
          { 'aria-hidden': 'true', style: { display: 'inline-flex', marginRight: 4, verticalAlign: '-2px' } },
          renderIcon(ui.icons.chat, 14),
        ),
        title,
      )
    }

    /**
     * The main composer's chat button: one click from where people type to the
     * sidebar tab. It lives outside the sidebar seats, so it reaches the
     * navigation controller through the captured service rather than props.
     */
    function ComposerChatButton() {
      var button = h(
        'button',
        {
          type: 'button',
          className: 'dsh-sc-iconButton',
          title: '在侧边栏打开聊天',
          'aria-label': '在侧边栏打开聊天',
          'data-dsh-sc': 'open-sidebar-chat',
          onClick: () => openChatTab(),
        },
        renderIcon(ui.icons.chat, 16),
      )
      return h(ui.Tooltip, { label: '在侧边栏打开聊天', side: 'top' }, button)
    }

    /**
     * Bring the chat tab to the front, opening it when it is not there yet.
     * @param sessionId - the composer's session, when the seat supplies one.
     */
    function openChatTab(sessionId) {
      var right = navigation.right
      if (right === undefined || right === null) return
      try {
        // `openTabIn` names the session explicitly and queues until that
        // session's surface is mounted; `openTab` needs one already mounted.
        if (typeof right.openTabIn === 'function' && typeof sessionId === 'string' && sessionId !== '') {
          right.openTabIn(sessionId, KIND)
          return
        }
        right.openTab(KIND)
      } catch (error) {
        // "no session surface is mounted" is a race with the sidebar's own
        // mounting, not a failure worth showing: the guide entry still opens it.
        if (typeof console !== 'undefined') console.warn('[sidebar-chat] 打开页签失败：', error)
      }
    }

    /** The navigation face, captured while the sidebar service is mounted. */
    var navigation = { right: undefined }

    /**
     * Register the tab type and both of its seats.
     *
     * `inject` lists cordis *service* names. The tab type is registered through
     * `ctx.inject`, because the registry service is provided a moment after the
     * native seat declares its slot; the bodies go through `ctx.slots.inject`,
     * because the seats themselves are declared by that same package.
     *
     * @param ctx - the client plugin context.
     */
    function apply(ctx) {
      ensureStyles()

      // A disabled/unloaded plugin does not always get a replacement copy to
      // hand its page-level listeners to; dispose them (and abandon whatever is
      // streaming) from the plugin's own effect as well.
      ctx.effect(
        () => () => {
          disposePageWatchers()
          for (const run of Array.from(activeStreams.values())) {
            if (run.runId !== '') stopRun(run.runId).catch(() => {})
            try {
              run.controller.abort()
            } catch {
              // Already aborted.
            }
          }
          activeStreams.clear()
        },
        'dsh-sidebar-chat: page watchers and turns',
      )

      // The composer button sits outside the sidebar, so it keeps its own
      // handle on the navigation controller instead of receiving it as a prop.
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register({ name: 'conversation.input.left', id: PLUGIN_ID, order: 21 }, ComposerChatButton),
          ),
        'dsh-sidebar-chat: composer button',
      )

      ctx.inject(['sidebarRight'], (injected) => {
        navigation.right = injected.get('sidebarRight')
        return () => {
          navigation.right = undefined
        }
      })

      ctx.inject(['sidebarRightTabs'], (injected) => {
        var tabs = injected.get('sidebarRightTabs')
        if (tabs === undefined || tabs === null) return undefined

        var disposeType = tabs.register({
          id: TYPE_ID,
          kind: KIND,
          priority: 'extension',
          // A turn in flight must survive the sidebar losing the seat (another
          // tab activated, the column collapsed) instead of being torn down.
          keepMounted: true,
          title: () => TAB_TITLE,
          guide: [
            {
              id: 'chat',
              order: 45,
              title: () => TAB_TITLE,
              description: () => '不绑定工作目录的轻量聊天：选模型、发文字和图片',
              icon: (iconProps) => renderIcon(ui.icons.chat, iconProps && iconProps.size ? iconProps.size : 16),
            },
          ],
        })

        var disposeBody = ctx.slots.inject('sidebar.right.pane.tab', () =>
          ctx.slots.register(
            {
              name: 'sidebar.right.pane.tab',
              key: TYPE_ID,
              inject: (sessionId) => ({ sessionId: sessionId }),
            },
            ChatBody,
          ),
        )
        var disposeTitle = ctx.slots.inject('sidebar.right.pane.tab.title', () =>
          ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TYPE_ID }, ChatTitle),
        )

        ctx.logger?.info?.(`[sidebar-chat] 侧边栏页签 ${KIND} 已注册（组件库${ui.usingKit ? '已' : '未'}加载）`)
        return () => {
          disposeTitle()
          disposeBody()
          disposeType()
        }
      })

      ctx.effect(
        () => () => {
          for (const url of blobUrls.values()) {
            Promise.resolve(url).then((value) => URL.revokeObjectURL(value)).catch(() => {})
          }
          blobUrls.clear()
        },
        'dsh-sidebar-chat: blob urls',
      )
    }

    module.exports = {
      name: PLUGIN_ID,
      inject: ['slots'],
      apply: apply,
      /** Exported for tests and for the guide entry's glyph reuse. */
      _internal: {
        stateOf: stateOf,
        TabState: TabState,
        KIND: KIND,
        TYPE_ID: TYPE_ID,
        ROUTE: ROUTE,
        usingKit: ui.usingKit,
        missingIcons: ui.missingIcons,
        iconNames: ICON_NAMES,
        isOnScreen: isOnScreen,
        durationText: durationText,
        markdownLabels: MARKDOWN_LABELS,
        MarkdownBoundary: MarkdownBoundary,
        /** Exposed so the SSE framing rules can be tested without a browser. */
        streamTurn: streamTurn,
        /** Exposed so the turn ownership rules can be driven directly. */
        sendDraft: sendDraft,
        requestStop: requestStop,
        abandonTurn: abandonTurn,
      },
    }

    return module.exports
  },
})
