window.__ModuleLoader__.load({
  id: '@local/dsh-selection-tools',
  factory(require) {
    const React = require('react');

    const PACKAGE = '@local/dsh-selection-tools';
    const NS = 'selectionTools';
    const SLOT = 'conversation.chat.text-interaction';
    const INTERACTION_ID = 'selection-tools';
    const KEY = 'selection-tools';
    const ENDPOINT = '/selection-tools/tts';
    const MAX_TEXT = 1500;

    const zh = {
      explain: '解释含义',
      speak: 'Edge TTS 播放',
      stop: '停止播放',
      copy: '复制文本',
      copied: '已复制',
      synthesizing: '正在合成…',
      failed: '失败：',
      tooLong: `选中的文字太长（最多 ${MAX_TEXT} 字）`,
      empty: '没有选中文字',
      prompt: '请解释下面这段选中文字的含义。先用一两句话概括，再分点说明其中的关键概念、背景或隐含意图；'
        + '如果包含代码、公式或专有名词，也请一并解释。',
    };
    const en = {
      explain: 'Explain selection',
      speak: 'Read aloud (Edge TTS)',
      stop: 'Stop playback',
      copy: 'Copy text',
      copied: 'Copied',
      synthesizing: 'Synthesizing…',
      failed: 'Failed: ',
      tooLong: `Selection is too long (max ${MAX_TEXT} characters)`,
      empty: 'Nothing is selected',
      prompt: 'Explain the meaning of the selected text below. Start with one or two sentences of summary, then cover its key concepts, background and implied intent; also explain any code, formula or proper noun it contains.',
    };

    /* Mirrors the shipped context menu: same surface material, radii, shadow, row metrics. */
    const css = `
.dshst-menu{position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;gap:0;
  min-width:min(156px,calc(100vw - 24px));max-width:min(360px,calc(100vw - 24px));padding:4px;border:0;
  border-radius:var(--dsw-radius-lg);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);
  box-shadow:var(--dsw-elevation-prominent);animation:dshst-in var(--dsh-menu-enter,40ms) ease-out}
.dshst-menu::before{content:'';position:absolute;inset:0;z-index:-1;border-radius:inherit;pointer-events:none;
  background:var(--dsw-specific-menu,var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2)));
  -webkit-backdrop-filter:var(--dsw-menu-backdrop-filter);backdrop-filter:var(--dsw-menu-backdrop-filter)}
.dshst-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;
  border-radius:var(--dsw-radius-md);background:transparent;cursor:pointer;
  font-family:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left}
.dshst-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshst-item:focus-visible{outline:none;background:var(--dsw-alias-interactive-bg-hover)}
.dshst-item:disabled{opacity:.4;cursor:not-allowed}
.dshst-note{padding:6px 8px;max-width:280px;font-family:inherit;font-size:13px;line-height:20px;
  color:var(--dsw-alias-state-error-primary)}
.dshst-note[data-tone=plain]{color:var(--dsw-alias-label-secondary)}
@keyframes dshst-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.dshst-menu{animation:none}}
`;

    /** One shared player: a new selection replaces whatever is speaking. */
    let player = null;
    const listeners = new Set();

    function isPlaying() {
      return player !== null;
    }

    function notify() {
      for (const listener of [...listeners]) listener();
    }

    function stopPlayback() {
      if (player === null) return;
      const { audio, url } = player;
      player = null;
      audio.pause();
      URL.revokeObjectURL(url);
      notify();
    }

    function startPlayback(blob) {
      stopPlayback();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      player = { audio, url };
      audio.addEventListener('ended', stopPlayback, { once: true });
      audio.addEventListener('error', stopPlayback, { once: true });
      notify();
      const started = audio.play();
      if (started !== undefined) started.catch(() => stopPlayback());
    }

    async function requestAudio(text) {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const payload = await response.json();
          if (payload && typeof payload.error === 'string') detail = payload.error;
        } catch {
          /* not JSON */
        }
        throw new Error(detail);
      }
      return response.blob();
    }

    function quoteLines(text) {
      return text.split(/\r?\n/u).map(line => (line === '' ? '>' : `> ${line}`)).join('\n');
    }

    function explainPrompt(t, text) {
      return `${t('prompt')}\n\n${quoteLines(text)}`;
    }

    /**
     * Client half of this bundle: a right-click menu over selected text.
     * @param ctx - Client plugin context with the services this bundle injects.
     */
    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = PACKAGE;
        tag.dataset.pluginCss = `${PACKAGE}/menu.css`;
        tag.textContent = css;
        document.head.appendChild(tag);
        return () => tag.remove();
      }, 'selection-tools: styles');

      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'selection-tools: dictionaries');

      function Menu({ dismiss, readText, clearSelection, sessionId, useSession, t }) {
        const usable = useSession(snapshot => !snapshot.removed
          && (snapshot.subagent === null || snapshot.subagent.address.mode === 'continuable'));
        const [phase, setPhase] = React.useState('idle');
        const [note, setNote] = React.useState(null);
        const [playing, setPlaying] = React.useState(isPlaying());

        React.useEffect(() => {
          const listener = () => setPlaying(isPlaying());
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        }, []);

        React.useEffect(() => {
          if (!usable) dismiss();
        }, [usable, dismiss]);

        if (!usable) return null;

        const busy = phase === 'sending' || phase === 'synthesizing';

        function fail(message) {
          setNote({ text: message, tone: 'error' });
        }

        function currentText() {
          const text = readText();
          if (text === null || text.trim() === '') {
            fail(t('empty'));
            return null;
          }
          if (text.length > MAX_TEXT) {
            fail(t('tooLong'));
            return null;
          }
          return text;
        }

        async function onExplain() {
          const text = currentText();
          if (text === null) return;
          const binding = ctx.sessions.binding(sessionId);
          if (binding === undefined) {
            fail(t('failed') + 'session is unavailable');
            return;
          }
          setPhase('sending');
          setNote(null);
          const result = await binding.session.prompt([{ type: 'text', text: explainPrompt(t, text) }], 'queue');
          if (result.ok) {
            clearSelection();
            dismiss();
            return;
          }
          setPhase('idle');
          fail(t('failed') + result.error.message);
        }

        async function onSpeak() {
          if (isPlaying()) {
            stopPlayback();
            dismiss();
            return;
          }
          const text = currentText();
          if (text === null) return;
          setPhase('synthesizing');
          setNote(null);
          try {
            const blob = await requestAudio(text);
            startPlayback(blob);
            clearSelection();
            dismiss();
          } catch (error) {
            setPhase('idle');
            fail(t('failed') + (error instanceof Error ? error.message : String(error)));
          }
        }

        async function onCopy() {
          const text = currentText();
          if (text === null) return;
          try {
            await navigator.clipboard.writeText(text);
            setNote({ text: t('copied'), tone: 'plain' });
          } catch (error) {
            fail(t('failed') + (error instanceof Error ? error.message : String(error)));
          }
        }

        const keep = event => { event.preventDefault(); };
        const speakLabel = playing ? t('stop') : (phase === 'synthesizing' ? t('synthesizing') : t('speak'));

        return React.createElement('div', {
          className: 'dshst-menu',
          role: 'menu',
          'data-menu-material': 'translucent',
          onPointerDown: keep,
        },
          React.createElement('button', {
            type: 'button',
            role: 'menuitem',
            className: 'dshst-item',
            disabled: busy,
            onPointerDown: keep,
            onClick: onExplain,
          }, t('explain')),
          React.createElement('button', {
            type: 'button',
            role: 'menuitem',
            className: 'dshst-item',
            disabled: phase === 'synthesizing',
            onPointerDown: keep,
            onClick: onSpeak,
          }, speakLabel),
          React.createElement('button', {
            type: 'button',
            role: 'menuitem',
            className: 'dshst-item',
            onPointerDown: keep,
            onClick: onCopy,
          }, t('copy')),
          note === null ? null : React.createElement('div', {
            className: 'dshst-note',
            'data-tone': note.tone,
          }, note.text),
        );
      }

      ctx.effect(() => ctx.uiConversation.interactions.register({
        id: INTERACTION_ID,
        onInteraction(request) {
          if (request.trigger !== 'contextmenu') return;
          const text = request.readText();
          if (text === null || text.trim() === '') return;
          const binding = ctx.sessions.binding(request.sessionId);
          if (binding === undefined) return;
          const snapshot = binding.session.getSnapshot();
          if (snapshot.removed) return;
          if (snapshot.subagent !== null && snapshot.subagent.address.mode !== 'continuable') return;
          request.preventDefault();
          request.open();
        },
      }), 'selection-tools: context menu interaction');

      ctx.slots.inject(SLOT, () => ctx.slots.register({ name: SLOT, key: KEY, locale: NS }, Menu));
    }

    return { name: 'selection-tools', inject: ['slots', 'locale', 'sessions', 'uiConversation'], apply };
  },
});
