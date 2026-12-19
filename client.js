/**
 * Model Crew — browser half (composer model menu → "Model crew").
 *
 * Registers one inline list section in the host's `conversation.input.model.options`
 * slot, at `order: 100`, so it always sits at the bottom of the root model menu.
 * The section lists the model catalog and lets the user tick the models that take
 * part in this conversation's mix; the host routes every request to the chief
 * picked from those models by `PRIORITY_ORDER`.
 *
 * Behaviour contracts kept here on purpose:
 *   · The panel never closes the menu itself. Only the host's own outside-click /
 *     Escape handling closes it; clicking text, group titles, whitespace, the search
 *     field, or a slider does nothing but interact. This file has no menu-close
 *     call at all, and no panel-level click handler is installed.
 *   · Every model row is one real `<button type="button" role="switch">` (whole row
 *     toggles the model; the visual check box is a non-interactive span inside it).
 *     Rows never intercept ArrowUp/ArrowDown/Tab/Escape; only ArrowLeft/ArrowRight
 *     on a ticked row with more than one advertised stop steps that model's effort.
 *   · Per-model effort sliders are the *real* `dsh-codex-effort-slider` component,
 *     mounted through `window.__dshCodexEffortSlider.mount(hostEl, { state, disabled,
 *     onChange, label })` (returns a disposer with `.update(state)`). Only when that
 *     plugin never publishes the API does the row fall back to a plain `<select>`.
 *     No hand-rolled slider, track, thumb or tick CSS lives here.
 *   · The only reasoning levels ever shown are the complete list the model itself
 *     advertises (`reasoning.efforts`); a model without reasoning metadata gets no
 *     slider and stores no effort. There is no generic four-level fallback.
 *   · Catalog and balances are module-level caches (30 s / 60 s TTL) with in-flight
 *     de-duplication; re-opening the menu paints cached data immediately and a stale
 *     refresh never clears the rows that are already on screen.
 *   · Keyboard reachability: when the catalog search is shown, `/` (without
 *     ctrl/meta/alt, outside text inputs and without IME composition) focuses the
 *     search box; ArrowUp/ArrowDown pressed inside the search box stay there instead
 *     of moving menu focus. Catalog retry buttons are `role="menuitem"` rows so the
 *     host's ArrowKeys/Tab navigation can reach and activate them.
 *   · Ticked models that are no longer in the loaded catalog (removed, or hidden as
 *     non-chat entries) render in a separate "not in the current catalog" group with
 *     the same switch rows; clicking one removes it from the mix. Orphans stay
 *     visible under search so they can always be cleared.
 *   · Writes go through `createMixWriter`, a single-flight optimistic queue: each user
 *     gesture is a pure `action(sessions) => nextSessions` applied to the desired
 *     value; the writer re-reads `form.getSnapshot()` right before each `mutate`,
 *     replays every unconfirmed action onto that fresh base, and passes the snapshot's
 *     numeric `revision` as `expectedRevision`. A rejected write re-reads the snapshot,
 *     replays the outstanding actions and retries once with the new revision; only a
 *     second failure surfaces an error and drops the optimistic overlay.
 *     The component mounts the writer with attach()/detach() (StrictMode-safe effect
 *     replay never kills the queue); detach stops notifications and lets queued writes
 *     drain so unmount never sets state; dispose() is the final teardown for tests.
 *   · Copy is localized through the `settings.modelCrew` dictionaries (zh/en share the
 *     same key set); only model/provider names and the models' own effort names stay
 *     verbatim. Layout uses `--dsw-*` theme tokens only and fits the 240 px root menu.
 *
 * Exported `internals` (offline tests read this object; names/contracts are stable):
 *   entriesOf(snapshot)                  normalize every stored session entry
 *   mixOfEntries(entries, sessionId)     ticked models of one conversation from an entries array
 *   mixOf(snapshot, sessionId)           same, reading a config snapshot
 *   modelsOf(group) / effortsOf(group, modelId) / effortStops(group, modelId) / defaultEffortOf(group, modelId)
 *   isChatModel(model)                   hides embedding/rerank/audio/moderation entries
 *   routeKey(provider, model) / withModel(sessions, sessionId, entry, selected)
 *   isMixedRoute(group) / mixedRouteSelected(selection)
 *   currentStopIndex(stops, effort, fallback) / inlineMixState(stops, activeId, labels)
 *   sameSessions(left, right)            semantic session-array equality (see comment)
 *   PRIORITY_ORDER / priorityOf(modelId) / chiefOf(mix)
 *   filterGroups(groups, query)          case-insensitive catalog search, empty groups hidden
 *   orphanModels(mix, groups)            ticked models with no row in the catalog (mix order, deduped)
 *   createMixWriter({ form })            optimistic single-flight write queue (see factory comment)
 *   createCatalogStore(options) / catalogStoreFor(remote)
 *   createBalanceStore(options) / balanceStoreFor(remote)
 *   prettyGroupName(group) / balanceTextOf(entry) / accountBalanceText(result)
 *   accountLocaleOf(locale) / groupBalanceText(group, balanceState)
 *   InlineEffortHost / EffortSelect     row effort control (codex mount host / native fallback)
 *   NS / ENTRY_ID / MIXED_PROVIDER / MIXED_MODEL
 *
 * Host sync note: `PRIORITY_ORDER` below is a verbatim mirror of the list in
 * `index.js` (the integration test compares both copies) — keep them in sync.
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-crew',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale dictionary namespace owned by this plugin. */
    const NS = 'settings.modelCrew'
    /** Host entry id, which is also the settings namespace the picker edits. */
    const ENTRY_ID = 'model-crew'
    /** Pseudo provider / model of the selectable mixed route itself. */
    const MIXED_PROVIDER = 'model-crew'
    const MIXED_MODEL = 'mixed'
    /** The DeepSeek account provider; its balance comes from the account service. */
    const DEEPSEEK_ACCOUNT = 'deepseek-account'
    /** Search box appears once the catalog holds more models than this. */
    const SEARCH_THRESHOLD = 8
    /** Obvious non-chat model ids (embeddings, rerankers, audio, moderation) shown nowhere. */
    const NON_CHAT_MODEL_PATTERN = /embedding|rerank|moderation|whisper|tts|transcri/i
    /** Catalog cache lifetime; stale entries render first and refresh in the background. */
    const CATALOG_TTL_MS = 30000
    /** Delay before re-reading a first catalog that came back empty. */
    const CATALOG_EMPTY_RETRY_MS = 1200
    /** How many delayed re-reads an empty catalog gets. */
    const CATALOG_EMPTY_MAX_RETRIES = 2
    /** Balance cache lifetime. */
    const BALANCE_TTL_MS = 60000
    /** Polling cadence while waiting for the codex slider plugin to publish its API. */
    const SLIDER_API_POLL_MS = 200
    const SLIDER_API_POLL_ATTEMPTS = 25

    const en = {
      mixLabel: 'Model crew',
      mixRouteName: 'Model crew',
      mixNone: 'Tap a model to add it. Added models work together.',
      mixEmpty: 'No models yet. Add a provider under Settings → Models first.',
      mixLoading: 'Loading\u2026',
      mixSaving: 'Saving\u2026',
      mixFailed: 'Could not save: ',
      mixFailedRetry: 'Could not save. Please try again.',
      mixConflict: 'Settings changed somewhere else. Please try again.',
      mixReadOnly: 'Can only view, not change',
      mixUnavailable: 'You cannot change the models right now.',
      catalogError: 'Could not load the model list.',
      catalogStale: 'Could not refresh. Showing the last list.',
      catalogRetry: 'Try again',
      effortDefault: 'Default',
      effortLabel: 'How hard to think',
      effortAria: '{model}: how hard to think',
      chiefBadge: 'Main',
      chiefLine: 'Now answering: {model}',
      searchPlaceholder: 'Find a model…',
      searchShortcut: 'Press / to find',
      searchEmpty: 'No model found.',
      rowAddAria: 'Add: {model}',
      rowRemoveAria: 'Remove: {model} (thinks: {effort})',
      rowRemoveAriaPlain: 'Remove: {model}',
      rowTitleAdd: '{id} · Tap to add',
      rowTitleRemove: '{id} · Tap to remove',
      rowTitleRemoveEffort: '{id} · Tap to remove; ←/→ changes how hard it thinks',
      catalogPartial: 'Some models could not be loaded: {names}',
      orphanGroup: 'Models not found',
      orphanHint: 'These models are gone or hidden. Tap one to remove it.',
      unknownError: 'unknown problem',
      routingTitle: 'Model routing',
      routingIntro: 'You usually do not need to change this. If one account runs out of balance or cannot sign in, the next account is used automatically.',
      routingEnabled: 'Use another account automatically (recommended)',
      routingEmpty: 'No models yet. Add a provider under Settings → Models first.',
      routingProviders: '{count} accounts',
      routingSingleProvider: '1 account',
      routingMoveUp: 'Move {provider} up',
      routingMoveDown: 'Move {provider} down',
      routingDragHint: 'Advanced: drag a row, or use the ↑/↓ buttons, to change which account is tried first.',
      routingSaveFailed: 'Could not save: ',
      crewWhat: 'Just ask. They share the work: plan, code, summarize.',
      crewHelp: 'Tap "Pick for me" to choose two models. You can also tap a model below to change them.',
      pickForMe: 'Pick for me',
      pickForMeAria: 'Pick two recommended models for me',
      pickForMeConfirm: 'Tap again to replace your models',
      pickForMeConfirmAria: 'Tap again to replace the current models with two recommended ones',
      pickForMeEmpty: 'No models are ready yet.',
      clearAll: 'Clear all',
      clearAllConfirm: 'Tap again to clear all',
      clearAllAria: 'Remove every model from this chat',
      chiefNone: 'No model selected yet. Messages use the default model. Tap "Pick for me" to choose two models.',
      helpersLine: 'Also helping: {count}',
      rowStateAdd: 'Add',
      rowStateOn: 'Added',
      routingSimple: 'You usually do not need to change this.',
      routingAdvanced: 'Advanced: choose which account is used first',
      entryHint: 'Want several models to help? Tap the big "Let two models help" button next to the message box. If you do not see it, tap "Model" above → "混合模型".',
      quickStart: 'Let two models help',
      quickStartAria: 'Turn on two-model help for this chat',
      quickStartBusy: 'Turning on…',
      quickStartFill: 'Pick the models',
      quickStartFilling: 'Picking models…',
      quickStartDone: 'Two models are helping',
      quickStartError: 'Could not turn it on. Please try again.',
      quickStartNoModel: 'No models are ready yet.',
      quickStartNoSelection: 'This chat cannot change its model right now.',
      quickStartBusyStream: 'A reply is still running. Wait for it to finish, then tap again.',
      quickStartNeedTwo: 'At least two models must be available.',
      quickStartOnHint: 'To change models, open the model menu above.',
    }

    const zh = {
      mixLabel: '混合模型',
      mixRouteName: '混合模型',
      mixNone: '点一下下面的模型就能加入。已加入的模型会一起帮忙。',
      mixEmpty: '还没有可用的模型。请先到「设置 → 模型」里添加。',
      mixLoading: '加载中…',
      mixSaving: '保存中…',
      mixFailed: '没有保存成功：',
      mixFailedRetry: '没有保存成功，请再试一次。',
      mixConflict: '设置被别的地方改了，请再试一次。',
      mixReadOnly: '只能看，不能改',
      mixUnavailable: '现在不能修改模型设置。',
      catalogError: '模型列表没有读出来。',
      catalogStale: '刷新失败，先给你看上次的列表。',
      catalogRetry: '再试一次',
      effortDefault: '默认',
      effortLabel: '想得多仔细',
      effortAria: '{model} 想得多仔细',
      chiefBadge: '主回答',
      chiefLine: '现在由 {model} 主回答',
      searchPlaceholder: '找模型…',
      searchShortcut: '按 / 开始找',
      searchEmpty: '没有找到这个模型。',
      rowAddAria: '加入：{model}',
      rowRemoveAria: '移出：{model}（现在想得多仔细：{effort}）',
      rowRemoveAriaPlain: '移出：{model}',
      rowTitleAdd: '{id} · 点一下加入',
      rowTitleRemove: '{id} · 点一下移出',
      rowTitleRemoveEffort: '{id} · 点一下移出；←/→ 调档位',
      catalogPartial: '有些模型没读出来：{names}',
      orphanGroup: '找不到的模型',
      orphanHint: '这些模型不在列表里了。点一下就能移出。',
      unknownError: '不知道哪里出了问题',
      routingTitle: '模型路由',
      routingIntro: '一般不用改。一个账号余额不够或登录失效时，会自动换下一个账号。',
      routingEnabled: '自动换用其他账号（建议打开）',
      routingEmpty: '还没有可用模型。请先到「设置 → 模型」里添加。',
      routingProviders: '{count} 个可用账号',
      routingSingleProvider: '1 个可用账号',
      routingMoveUp: '把 {provider} 往前移',
      routingMoveDown: '把 {provider} 往后移',
      routingDragHint: '高级：按住拖动，或点 ↑/↓ 按钮，可以改先用哪个账号。',
      routingSaveFailed: '没有保存成功：',
      crewWhat: '你只要提问，它们会自己分工：想办法、写代码、总结。',
      crewHelp: '点「一键帮我选好」会自动选两个模型；也可以点下面的模型自己换。',
      pickForMe: '一键帮我选好',
      pickForMeAria: '帮我选两个推荐的模型',
      pickForMeConfirm: '再点一次，换成推荐的模型',
      pickForMeConfirmAria: '再点一次，把现在的模型换成两个推荐的模型',
      pickForMeEmpty: '还没有可以选的模型。',
      clearAll: '全部清空',
      clearAllConfirm: '再点一次，全部清空',
      clearAllAria: '把这场对话里的模型全部移出',
      chiefNone: '还没有选模型。发送时会先用默认模型回答。点「一键帮我选好」可以选两个一起用。',
      helpersLine: '还有 {count} 个模型帮忙',
      rowStateAdd: '加入',
      rowStateOn: '已加入',
      routingSimple: '一般不用改。',
      routingAdvanced: '高级：改先用哪个账号',
      entryHint: '想让几个模型一起帮忙？点输入框旁边的大按钮「让两个模型一起帮忙」。如果没看到，就点上面的「模型」→「混合模型」。',
      quickStart: '让两个模型一起帮忙',
      quickStartAria: '为这场对话开启两个模型一起帮忙',
      quickStartBusy: '正在开启…',
      quickStartFill: '一键选好模型',
      quickStartFilling: '正在选模型…',
      quickStartDone: '已开启：两个模型一起帮忙',
      quickStartError: '没有开启成功，请再试一次。',
      quickStartNoModel: '还没有可以选的模型。',
      quickStartNoSelection: '这场对话现在不能换模型。',
      quickStartBusyStream: '现在正在回答。等回答完，再点一次。',
      quickStartNeedTwo: '至少要两个可用的模型。',
      quickStartOnHint: '想换模型，请打开上面的「模型」菜单。',
    }

    /** Provider id → readable group title; `deepseek-account` reads as "DeepSeek". */
    const GROUP_NAMES = {
      deepseek: 'DeepSeek',
      'deepseek-account': 'DeepSeek',
      'deepseek-official': 'DeepSeek',
      'deepseek-api': 'DeepSeek',
      openai: 'OpenAI',
      anthropic: 'Anthropic',
      google: 'Google',
      gemini: 'Google',
      qwen: 'Qwen',
      grok: 'Grok',
      xai: 'Grok',
      kimi: 'Kimi',
      moonshot: 'Kimi',
      glm: 'GLM',
      zhipu: 'GLM',
      cephalon: '端脑云',
      'cephalon-cloud': '端脑云',
      minimax: 'MiniMax',
    }

    const CSS = [
      '.mcCrew{display:flex;flex-direction:column;gap:4px;min-width:0;min-height:0;max-height:min(420px,60vh);',
      'overflow-y:auto;overscroll-behavior:contain;padding:6px 0 2px;margin-top:4px;',
      'border-top:.5px solid var(--dsw-alias-border-l2)}',
      '.mcHintOnly{max-height:none;overflow:visible;padding:4px 0 0}',
      '.mcHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;padding:2px 8px}',
      '.mcHeadTitle{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;font-weight:600;',
      'color:var(--dsw-alias-label-tertiary)}',
      '.mcHeadDot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-business-primary)}',
      '.mcHeadRight{display:inline-flex;align-items:center;gap:6px;flex:none}',
      '.mcHeadCount{flex:none;padding:0 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);',
      'font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mcSaving{flex:none;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.mcEasy{display:flex;flex-direction:column;gap:8px;margin:2px 4px 6px;padding:10px 10px 12px;',
      'border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-layer-1);',
      'border:1px solid var(--dsw-alias-border-l2)}',
      '.mcNow{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.mcChiefLine{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary);',
      'overflow-wrap:anywhere}',
      '.mcChiefNone{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-secondary)}',
      '.mcHelpersLine{margin:0;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.mcEasyHelp{margin:0;font-size:13px;line-height:19px;color:var(--dsw-alias-label-secondary)}',
      '.mcQuick{display:flex;flex-direction:column;gap:6px}',
      '.mcQuickPrimary{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;',
      'width:100%;min-height:44px;margin:0;padding:8px 12px;border:0;border-radius:var(--dsw-radius-md);',
      'background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);',
      'font:inherit;font-size:14px;line-height:20px;font-weight:600;cursor:pointer;text-align:center}',
      '.mcQuickPrimary:focus-visible,.mcQuickGhost:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid',
      ' var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.mcQuickPrimary:disabled,.mcQuickGhost:disabled{opacity:.5;cursor:default}',
      '@media (hover:hover){.mcQuickPrimary:not(:disabled):hover{filter:brightness(1.05)}}',
      '.mcQuickGhost{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;',
      'width:100%;min-height:44px;margin:0;padding:6px 12px;border:1px solid var(--dsw-alias-border-l4);',
      'border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);',
      'font:inherit;font-size:13px;line-height:18px;cursor:pointer}',
      '.mcQuickDanger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);',
      'font-weight:600}',
      '@media (hover:hover){.mcQuickGhost:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.mcSearchRow{padding:2px 4px 4px}',
      '.mcSearch{box-sizing:border-box;display:block;width:100%;height:28px;padding:0 8px;',
      'border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;outline:none}',
      '.mcSearch::placeholder{color:var(--dsw-alias-label-caption)}',
      '.mcSearch:focus-visible{border-color:var(--dsw-alias-state-business-primary);',
      'box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.mcGroupBlock{display:flex;flex-direction:column;min-width:0}',
      '.mcGroup{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;',
      'padding:8px 10px 2px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.mcGroupName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
      '.mcBalance{flex:none;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;',
      'color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.mcRowBalance{flex:none;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;',
      'color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.mcItem{display:flex;flex-direction:column;min-width:0}',
      '.mcRow{box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:8px;width:100%;min-height:44px;',
      'margin:0;padding:8px 10px;border:0;border-radius:var(--dsw-radius-md);background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:20px;font-weight:400;',
      'text-align:left;cursor:pointer;outline:none;appearance:none;-webkit-appearance:none}',
      '@media (hover:hover){.mcRow:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.mcRow:focus-visible{background:var(--dsw-alias-interactive-bg-hover);',
      'outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));',
      'outline-offset:-2px}',
      '.mcRow:disabled{color:var(--dsw-alias-label-dimmed);cursor:default;opacity:.6}',
      '.mcCheck{box-sizing:border-box;flex:none;display:inline-flex;align-items:center;justify-content:center;',
      'width:20px;height:20px;border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-primary-foreground);font-size:13px;line-height:1;',
      'pointer-events:none}',
      '.mcCheckOn{background:var(--dsw-alias-state-business-primary);border-color:transparent}',
      '.mcName{flex:1 1 96px;min-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:inherit}',
      '.mcState{flex:none;display:inline-flex;align-items:center;min-height:22px;padding:0 8px;border-radius:999px;',
      'border:1px solid var(--dsw-alias-border-l4);color:var(--dsw-alias-label-secondary);',
      'font-size:12px;line-height:20px;font-weight:500;white-space:nowrap;pointer-events:none}',
      '.mcStateOn{border-color:transparent;background:var(--dsw-alias-state-business-primary);',
      'color:var(--dsw-alias-label-primary-foreground)}',
      '.mcChief{flex:none;display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:999px;',
      'border:.5px solid var(--dsw-alias-border-l4);',
      'border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);',
      'background:var(--dsw-alias-bg-layer-2);',
      'background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);',
      'color:var(--dsw-alias-state-business-primary);font-size:11px;line-height:1;font-weight:600;',
      'white-space:nowrap;pointer-events:none}',
      '.mcEffortRow{display:flex;flex-direction:column;gap:6px;min-width:0;margin:0 8px 8px;',
      'padding:7px 8px 9px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}',
      '.mcEffortHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;',
      'font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary)}',
      '.mcEffortLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mcEffortValue{flex:none;font-weight:500;color:var(--dsw-alias-state-business-primary);white-space:nowrap}',
      '.mcSliderHost{width:100%;min-width:0}',
      '.mcSelect{box-sizing:border-box;display:block;width:100%;height:28px;padding:0 8px;',
      'border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);',
      'font:inherit;font-size:12px;line-height:18px;outline:none}',
      '.mcSelect:focus-visible{box-shadow:0 0 0 var(--dsw-focus-ring-width,2px) ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))}',
      '.mcSelect:disabled{opacity:.55;cursor:default}',
      '.mcNote{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0;padding:2px 8px;',
      'font-size:13px;line-height:19px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}',
      '.mcNoteError{color:var(--dsw-alias-state-error-primary)}',
      '.mcNoteWarn{color:var(--dsw-alias-state-warn-primary)}',
      '.mcOrphanHint{margin:0 8px 4px;padding:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.mcAlert{padding:6px 8px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover-danger)}',
      '.mcBtn{box-sizing:border-box;flex:none;min-height:32px;padding:0 12px;font:inherit;font-size:13px;line-height:18px;',
      'cursor:pointer;color:var(--dsw-alias-label-secondary);background:transparent;',
      'border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm)}',
      '.mcBtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '@media (hover:hover){.mcBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.mcQuickStartWrap{display:inline-flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;max-width:100%}',
      '.mcQuickStart{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;',
      'min-height:36px;margin:0;padding:0 14px;border:0;border-radius:999px;cursor:pointer;',
      'background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-foreground);',
      'font:inherit;font-size:13px;line-height:18px;font-weight:600;white-space:nowrap}',
      '.mcQuickStart:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.mcQuickStart:disabled{opacity:.6;cursor:default}',
      '@media (hover:hover){.mcQuickStart:not(:disabled):hover{filter:brightness(1.05)}}',
      '.mcQuickStartOn{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:18px;',
      'font-weight:600;color:var(--dsw-alias-state-business-primary);white-space:nowrap}',
      '.mcQuickStartError{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);',
      'flex-basis:100%;max-width:100%;overflow-wrap:anywhere}',
      '.mcQuickStartNote{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);',
      'flex-basis:100%;max-width:100%;overflow-wrap:anywhere}',
      // ---- Adaptive provider routing settings page ----
      '.mrPage{display:flex;flex-direction:column;gap:12px;padding:4px 2px;min-width:0}',
      '.mrIntro{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.mrToolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.mrToggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.mrBtn{box-sizing:border-box;height:26px;padding:0 10px;font:inherit;font-size:12px;line-height:18px;cursor:pointer;',
      'color:var(--dsw-alias-label-secondary);background:transparent;border:.5px solid var(--dsw-alias-border-l4);',
      'border-radius:var(--dsw-radius-sm)}',
      '@media (hover:hover){.mrBtn:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.mrBtn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}',
      '.mrBtn:disabled{opacity:.5;cursor:default}',
      '.mrNote{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.mrErr{color:var(--dsw-alias-state-error-primary)}',
      '.mrGroup{display:flex;flex-direction:column;gap:6px;min-width:0;padding:10px;border-radius:var(--dsw-radius-md);',
      'border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.mrGroupHead{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
      '.mrGroupName{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary);overflow:hidden;',
      'text-overflow:ellipsis;white-space:nowrap}',
      '.mrChip{flex:none;font-size:11px;line-height:16px;padding:0 7px;border-radius:999px;',
      'background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
      '.mrOrder{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.mrRow{display:flex;align-items:center;gap:8px;min-width:0;padding:5px 8px;border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-bg-base);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}',
      '.mrRow[draggable="true"]{cursor:grab}',
      '.mrRow.mrRowDragging{opacity:.45}',
      '.mrRow.mrRowDrop{outline:1px dashed var(--dsw-alias-state-business-primary);outline-offset:-1px;',
      'background:var(--dsw-alias-interactive-bg-hover)}',
      '.mrGrip{flex:none;color:var(--dsw-alias-label-caption);font-size:11px;line-height:1;letter-spacing:-1px;',
      'user-select:none;pointer-events:none}',
      '.mrIdx{flex:none;width:18px;text-align:right;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.mrProv{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.mrProvId{color:var(--dsw-alias-label-caption);font-size:11px;margin-left:6px}',
      '.mrActions{display:inline-flex;align-items:center;gap:4px;flex:none}',
      '.mrMini{box-sizing:border-box;min-height:32px;padding:0 9px;font:inherit;font-size:12px;line-height:18px;cursor:pointer;',
      'color:var(--dsw-alias-label-secondary);background:transparent;border:.5px solid var(--dsw-alias-border-l4);',
      'border-radius:var(--dsw-radius-sm)}',
      '@media (hover:hover){.mrMini:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.mrMini:disabled{opacity:.4;cursor:default}',
      '.mrEmpty{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.mrAdvanced{margin-top:2px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.mrSummary{cursor:pointer;padding:4px 0;font-size:13px;line-height:20px;font-weight:500;',
      'color:var(--dsw-alias-label-secondary)}',
      '.mrSummary:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid ',
      'var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
    ].join('')

    // ---------------------------------------------------------------------------
    // Small pure helpers
    // ---------------------------------------------------------------------------

    /** Render an unknown thrown value as an error message (empty when unavailable). */
    function messageOf(error) {
      if (error instanceof Error) return error.message
      return typeof error === 'string' ? error : ''
    }

    /** A non-empty session id, or '' when a value cannot address a session. */
    function sessionIdOf(value) {
      return typeof value === 'string' && value.trim() !== '' ? value : ''
    }

    /** Route key of one model pair. */
    function routeKey(provider, model) {
      return `${provider}/${model}`
    }

    /** Whether a catalog group (or id) is the mixed route's own pseudo provider. */
    function isMixedRoute(group) {
      if (group === null || group === undefined) return false
      const id = typeof group === 'string' ? group : group.id
      return id === MIXED_PROVIDER
    }

    /**
     * Normalize a raw `sessions` array: malformed entries and unknown fields are
     * dropped, known fields are copied into detached objects. Never throws.
     */
    function normalizeSessions(value) {
      const list = Array.isArray(value) ? value : []
      const entries = []
      for (const entry of list) {
        if (entry === null || entry === undefined || typeof entry !== 'object') continue
        const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : ''
        if (sessionId === '') continue
        const models = []
        if (Array.isArray(entry.models)) {
          for (const item of entry.models) {
            if (item === null || item === undefined || typeof item !== 'object') continue
            models.push({
              provider: typeof item.provider === 'string' ? item.provider : '',
              model: typeof item.model === 'string' ? item.model : '',
              effort: typeof item.effort === 'string' ? item.effort : '',
            })
          }
        }
        entries.push({ sessionId, models })
      }
      return entries
    }

    /**
     * Every stored mix entry of a config snapshot, normalized to the declared
     * fields. Accepts a snapshot (or a raw sessions array); anything else is empty.
     */
    function entriesOf(snapshot) {
      if (Array.isArray(snapshot)) return normalizeSessions(snapshot)
      if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return []
      const value = snapshot.value
      if (value === null || value === undefined || typeof value !== 'object') return []
      return normalizeSessions(value.sessions)
    }

    /**
     * One conversation's ticked models from an entries array, normalized and
     * detached. Half-filled models (empty provider or model) are skipped.
     */
    function mixOfEntries(entries, sessionId) {
      const id = sessionIdOf(sessionId)
      if (id === '') return []
      const list = Array.isArray(entries) ? entries : []
      const entry = list.find(candidate => candidate !== null && candidate !== undefined
        && typeof candidate === 'object' && candidate.sessionId === id)
      if (entry === undefined || !Array.isArray(entry.models)) return []
      const mix = []
      for (const item of entry.models) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const provider = typeof item.provider === 'string' ? item.provider : ''
        const model = typeof item.model === 'string' ? item.model : ''
        if (provider === '' || model === '') continue
        mix.push({ provider, model, effort: typeof item.effort === 'string' ? item.effort : '' })
      }
      return mix
    }

    /** One conversation's ticked models, read from a config snapshot. */
    function mixOf(snapshot, sessionId) {
      return mixOfEntries(entriesOf(snapshot), sessionId)
    }

    /** Advertised models of one provider group (malformed entries dropped). */
    function modelsOf(group) {
      if (group === null || group === undefined || typeof group !== 'object') return []
      if (!Array.isArray(group.models)) return []
      return group.models.filter(model => model !== null && model !== undefined && typeof model === 'object')
    }

    /**
     * Whether a catalog model looks like a conversational model. Models whose id
     * names an embedding / rerank / moderation / speech / transcription endpoint are
     * hidden from the picker (host configuration is not touched).
     */
    function isChatModel(model) {
      if (model === null || model === undefined || typeof model !== 'object') return false
      const id = typeof model.id === 'string' ? model.id : ''
      if (id === '') return false
      return !NON_CHAT_MODEL_PATTERN.test(id)
    }

    /**
     * Reasoning effort stops advertised for one model, in the provider's own order
     * and with the provider's own display names. Empty when the model advertises
     * no reasoning metadata — there is deliberately no generic fallback list.
     */
    function effortsOf(group, modelId) {
      const model = modelsOf(group).find(candidate => candidate.id === modelId)
      const reasoning = model !== undefined && model !== null ? model.reasoning : undefined
      const efforts = reasoning !== undefined && reasoning !== null && Array.isArray(reasoning.efforts)
        ? reasoning.efforts
        : []
      const stops = []
      const seen = new Set()
      for (const effort of efforts) {
        if (effort === null || effort === undefined || typeof effort !== 'object') continue
        const id = typeof effort.id === 'string' ? effort.id : ''
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        stops.push({ id, name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : id })
      }
      return stops
    }

    /** The exact stops a model row shows: only what the model itself advertises. */
    function effortStops(group, modelId) {
      return effortsOf(group, modelId)
    }

    /** Model-level default reasoning effort id, if the catalog names one. */
    function defaultEffortOf(group, modelId) {
      const model = modelsOf(group).find(candidate => candidate.id === modelId)
      const reasoning = model !== undefined && model !== null ? model.reasoning : undefined
      return reasoning !== undefined && reasoning !== null && typeof reasoning.defaultEffort === 'string'
        ? reasoning.defaultEffort
        : ''
    }

    /**
     * Index of the stop a row should show: the stored effort when it is one of the
     * advertised stops, otherwise the model's default when advertised, otherwise the
     * first stop (0). An empty stop list also answers 0; callers hide the slider then.
     */
    function currentStopIndex(stops, effort, fallback) {
      const list = Array.isArray(stops) ? stops : []
      if (list.length === 0) return 0
      if (typeof effort === 'string' && effort !== '') {
        const at = list.findIndex(stop => stop !== null && stop !== undefined && stop.id === effort)
        if (at >= 0) return at
      }
      if (typeof fallback === 'string' && fallback !== '') {
        const at = list.findIndex(stop => stop !== null && stop !== undefined && stop.id === fallback)
        if (at >= 0) return at
      }
      return 0
    }

    /**
     * New `sessions` array with one model's membership and effort applied to one
     * conversation. The updated conversation keeps its position (new conversations
     * append); every other conversation's entry is preserved untouched; removing a
     * conversation's last model drops that conversation's entry entirely. Unknown
     * and malformed fields are normalized away. An invalid session id or model pair
     * leaves the data (and the original array reference) unchanged.
     */
    function withModel(sessions, sessionId, entry, selected) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return sessions
      if (entry === null || entry === undefined || typeof entry !== 'object') return sessions
      const provider = typeof entry.provider === 'string' ? entry.provider : ''
      const model = typeof entry.model === 'string' ? entry.model : ''
      if (provider === '' || model === '') return sessions
      const effort = typeof entry.effort === 'string' ? entry.effort : ''
      const base = normalizeSessions(sessions)
      const route = routeKey(provider, model)
      const current = base.find(candidate => candidate.sessionId === sessionId)
      const currentModels = current === undefined ? [] : current.models
      const index = currentModels.findIndex(item => routeKey(item.provider, item.model) === route)
      let nextModels
      if (selected) {
        nextModels = index >= 0
          ? currentModels.map((item, at) => (at === index
            ? { provider: item.provider, model: item.model, effort }
            : item))
          : [...currentModels, { provider, model, effort }]
      } else {
        nextModels = currentModels.filter(item => routeKey(item.provider, item.model) !== route)
      }
      const result = []
      let placed = false
      for (const candidate of base) {
        if (candidate.sessionId !== sessionId) {
          result.push(candidate)
          continue
        }
        if (placed) continue
        placed = true
        if (nextModels.length > 0) result.push({ sessionId, models: nextModels })
      }
      if (!placed && nextModels.length > 0) result.push({ sessionId, models: nextModels })
      return result
    }

    /**
     * Replace one conversation's whole mix in a `sessions` array. Other
     * conversations stay untouched; malformed entries are normalized away; an
     * empty list removes the conversation's entry. The "Pick for me" and "Clear
     * all" actions use this so one tap can set or clear the complete roster.
     */
    function withSessionModels(sessions, sessionId, models) {
      if (typeof sessionId !== 'string' || sessionId.trim() === '') return sessions
      const base = normalizeSessions(sessions)
      const nextModels = []
      for (const item of Array.isArray(models) ? models : []) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const provider = typeof item.provider === 'string' ? item.provider : ''
        const model = typeof item.model === 'string' ? item.model : ''
        if (provider === '' || model === '') continue
        nextModels.push({
          provider,
          model,
          effort: typeof item.effort === 'string' ? item.effort : '',
        })
      }
      const result = []
      let placed = false
      for (const candidate of base) {
        if (candidate.sessionId !== sessionId) {
          result.push(candidate)
          continue
        }
        if (placed) continue
        placed = true
        if (nextModels.length > 0) result.push({ sessionId, models: nextModels })
      }
      if (!placed && nextModels.length > 0) result.push({ sessionId, models: nextModels })
      return result
    }

    /** Display name of one model row. */
    function modelName(model) {
      if (model === null || model === undefined) return ''
      if (typeof model.name === 'string' && model.name !== '') return model.name
      return typeof model.id === 'string' ? model.id : ''
    }

    // ---------------------------------------------------------------------------
    // Adaptive provider routing: naming, settings read/write, settings page
    // ---------------------------------------------------------------------------

    const DISPLAY_BRANDS = [
      [/^deepseek(?=[-. ]|$)/i, 'DeepSeek'],
      [/^gemini(?=[-. ]|$)/i, 'Gemini'],
      [/^minimax(?=[-. ]|$)/i, 'MiniMax'],
      [/^glm(?=[-. ]|$)/i, 'GLM'],
      [/^kimi(?=[-. ]|$)/i, 'Kimi'],
      [/^qwen([0-9.]+)(?=[-. :]|$)/i, (_, n) => `Qwen${n}`],
      [/^qwen(?=[-. ]|$)/i, 'Qwen'],
      [/^qwq(?=[-. ]|$)/i, 'QwQ'],
      [/^gpt(?=[-. ]|$)/i, 'GPT'],
      [/^claude(?=[-. ]|$)/i, 'Claude'],
      [/^grok(?=[-. ]|$)/i, 'Grok'],
      [/^mistral(?=[-. ]|$)/i, 'Mistral'],
    ]

    /** Normalize a raw display name without knowing the model family. */
    function normalizeModelDisplayName(rawName) {
      let out = String(rawName || '').trim()
      for (const [pattern, brand] of DISPLAY_BRANDS) {
        if (!pattern.test(out)) continue
        out = out.replace(pattern, brand)
        break
      }
      out = out.replace(/-([a-z])/g, (_, c) => `-${c.toUpperCase()}`)
      return out.replace(/^[a-z]/, c => c.toUpperCase())
    }

    function officialWord(part) {
      const text = String(part || '')
      return text.length === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1)
    }

    /**
     * Official display name for a model id (mirrors the family picker and
     * the host router, so every surface names one model variant the same way).
     */
    function officialModelName(id, fallbackName) {
      const rawId = String(id || '').trim()
      const raw = String(fallbackName || rawId || '').trim()
      const key = rawId.toLowerCase()
      if (key === '') return normalizeModelDisplayName(raw)
      if (key === 'mixed' || key === 'model-crew') return normalizeModelDisplayName(raw)
      // Drop a trailing `-free` offer marker (Our Free Model's free lane) so
      // the free offer merges with the same official model type.
      if (/-free$/.test(key)) return officialModelName(key.slice(0, -5), raw)
      let match = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d+))?(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const family = officialWord(match[1])
        const version = match[3] !== undefined ? `${match[2]}.${match[3]}` : match[2]
        const extra = match[4] === undefined || match[4] === '' ? '' : ' ' + match[4].split('-').filter(Boolean).map(officialWord).join(' ')
        return `Claude ${family} ${version}${extra}`
      }
      match = /^gpt-(\d+(?:\.\d+)?)(o?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const rest = match[3] || ''
        const date = /(?:^|-)(\d{4}-\d{2}-\d{2})$/.exec(rest)
        let clean = rest
        if (date !== null) clean = rest.slice(0, rest.length - date[0].length)
        const words = clean.split('-').filter(Boolean).map(part => (part === 'mini' || part === 'nano' ? part : officialWord(part)))
        let out = `GPT-${match[1]}${match[2]}`
        if (words.length > 0) out += ' ' + words.join(' ')
        if (date !== null) out += ` (${date[1]})`
        return out
      }
      match = /^o(\d+)(?:-(.*))?$/.exec(key)
      if (match !== null) return `o${match[1]}` + (match[2] ? `-${match[2]}` : '')
      match = /^deepseek-v(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
        return `DeepSeek-V${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
      }
      match = /^deepseek-(.+)$/.exec(key)
      if (match !== null) {
        const fromName = /deepseek[\s\-_]*v?(\d+(?:\.\d+)?)/i.exec(raw)
        const version = fromName !== null ? fromName[1] : ''
        const words = match[1].split('-').filter(Boolean).map(officialWord)
        return `DeepSeek${version !== '' ? `-V${version}` : ''}` + (words.length > 0 ? '-' + words.join('-') : '')
      }
      match = /^gemini-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
        return `Gemini ${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
      }
      match = /^minimax-(.+)$/.exec(key)
      if (match !== null) {
        const words = match[1].split('-').filter(Boolean).map(part => (/^m/i.test(part) ? `M${part.slice(1)}` : officialWord(part)))
        return 'MiniMax-' + words.join('-')
      }
      match = /^glm-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
        return `GLM-${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
      }
      match = /^kimi-k(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
        return `Kimi K${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
      }
      match = /^qwen-?(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const rest = (match[2] || '').split(':')[0]
        const words = rest.split('-').filter(Boolean).map(officialWord)
        return `Qwen${match[1]}` + (words.length > 0 ? '-' + words.join('-') : '')
      }
      match = /^grok-(\d+(?:\.\d+)?)(?:-(.*))?$/.exec(key)
      if (match !== null) {
        const words = (match[2] || '').split('-').filter(Boolean).map(officialWord)
        return `Grok ${match[1]}` + (words.length > 0 ? ' ' + words.join(' ') : '')
      }
      return normalizeModelDisplayName(raw)
    }

    /** Canonical variant key of one official name (shared with the host router). */
    function variantKeyOfName(name) {
      return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    }

    /** Variant key + official name for one provider model entry. */
    function describeVariant(id, fallbackName) {
      const name = officialModelName(id, fallbackName)
      return { key: variantKeyOfName(name), name }
    }

    /** One provider's offering of one variant. */
    function variantEntryOf(group, model) {
      const rawName = modelName(model)
      const variant = describeVariant(model.id, rawName)
      return {
        provider: group.id,
        providerName: prettyGroupName(group),
        model: model.id,
        name: rawName,
        variantKey: variant.key,
        variantName: variant.name,
      }
    }

    /** Default provider preference for a variant when no route was arranged. */
    function defaultProviderRank(provider) {
      if (provider === DEEPSEEK_ACCOUNT) return 0
      if (provider === 'deepseek-official' || provider === 'deepseek') return 1
      return 2
    }

    /**
     * Collapse provider catalogs into model variants: one row per official
     * model type, carrying every provider that offers it. Input groups are
     * the raw catalog (including non-chat rows, which are skipped).
     */
    function variantRows(groups, hiddenSet) {
      const map = new Map()
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || group === undefined || typeof group !== 'object' || isMixedRoute(group)) continue
        if (typeof group.id !== 'string' || group.id === '') continue
        for (const model of modelsOf(group)) {
          if (!isChatModel(model)) continue
          if (typeof model.id !== 'string' || model.id === '') continue
          if (hiddenSet instanceof Set && hiddenSet.has(group.id + '/' + model.id)) continue
          const entry = variantEntryOf(group, model)
          if (entry.variantKey === '') continue
          let row = map.get(entry.variantKey)
          if (row === undefined) {
            row = { key: entry.variantKey, name: entry.variantName, providers: [] }
            map.set(entry.variantKey, row)
          }
          if (!row.providers.some(existing => existing.provider === entry.provider)) row.providers.push(entry)
        }
      }
      const rows = [...map.values()]
      for (const row of rows) {
        row.providers.sort((left, right) => defaultProviderRank(left.provider) - defaultProviderRank(right.provider)
          || left.provider.localeCompare(right.provider))
      }
      rows.sort((left, right) => left.name.localeCompare(right.name))
      return rows
    }

    /** Read the model-picker hidden list (maintained by the visibility plugins). */
    function readHiddenModels() {
      try {
        if (typeof localStorage === 'undefined' || localStorage === null) return '[]'
        return localStorage.getItem('dsh-model-picker.hidden.v1') || '[]'
      } catch {
        return '[]'
      }
    }

    function hiddenSetOf(json) {
      try {
        const arr = JSON.parse(json)
        return new Set(Array.isArray(arr) ? arr.map(String) : [])
      } catch {
        return new Set()
      }
    }

    /** Subscribe to hidden-model changes; returns the live hidden key set. */
    function useHiddenModels() {
      const [json, setJson] = React.useState(() => readHiddenModels())
      React.useEffect(() => {
        const onHidden = () => setJson(readHiddenModels())
        try {
          if (typeof window !== 'undefined' && window !== null && typeof window.addEventListener === 'function') {
            window.addEventListener('dsh-model-picker-hidden-changed', onHidden)
            window.addEventListener('storage', onHidden)
            return () => {
              window.removeEventListener('dsh-model-picker-hidden-changed', onHidden)
              window.removeEventListener('storage', onHidden)
            }
          }
        } catch {
          // A host without window events simply never refreshes.
        }
        return undefined
      }, [])
      return React.useMemo(() => hiddenSetOf(json), [json])
    }

    /** Filter catalog groups down to the models visible in the model picker. */
    function filterHiddenGroups(groups, hiddenSet) {
      const out = []
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || group === undefined || typeof group !== 'object' || isMixedRoute(group)) continue
        const groupId = typeof group.id === 'string' ? group.id : ''
        const models = modelsOf(group).filter(model => isChatModel(model) && !(hiddenSet instanceof Set
          && hiddenSet.has(groupId + '/' + (typeof model?.id === 'string' ? model.id : ''))))
        if (models.length > 0) out.push({ ...group, models })
      }
      return out
    }

    /** Variant key of one provider/model route (catalog names versionless ids). */
    function variantKeyOfRoute(groups, provider, modelId) {
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || group === undefined || typeof group !== 'object' || group.id !== provider) continue
        for (const model of modelsOf(group)) {
          if (model !== null && model !== undefined && model.id === modelId) {
            return variantKeyOfName(officialModelName(modelId, modelName(model)))
          }
        }
      }
      return variantKeyOfName(officialModelName(modelId, modelId))
    }

    /** Normalize the routing settings stored in this plugin's Config. */
    function normalizeRoutes(raw) {
      const list = Array.isArray(raw) ? raw : []
      const out = []
      const seen = new Set()
      for (const item of list) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const variant = typeof item.variant === 'string' ? item.variant.trim().toLowerCase() : ''
        if (variant === '' || seen.has(variant)) continue
        seen.add(variant)
        const providers = []
        for (const provider of Array.isArray(item.providers) ? item.providers : []) {
          if (typeof provider !== 'string') continue
          const id = provider.trim()
          if (id === '' || providers.includes(id)) continue
          providers.push(id)
        }
        out.push({
          variant,
          name: typeof item.name === 'string' ? item.name : '',
          providers,
        })
      }
      return out
    }

    /** Effective provider order for one variant: configured order, then the rest in default order. */
    function effectiveOrder(row, routes) {
      const route = routes.find(item => item.variant === row.key)
      const configured = route === undefined ? [] : route.providers
      // One variant can be offered by the same provider under several model
      // ids (e.g. a paid and a free offer). They all belong to the same
      // variant row and are grouped per provider, so one provider appears
      // once in the order while each of its offers stays selectable.
      const byProvider = new Map()
      for (const entry of row.providers) {
        if (!byProvider.has(entry.provider)) byProvider.set(entry.provider, [])
        byProvider.get(entry.provider).push(entry)
      }
      const ordered = []
      const seen = new Set()
      for (const provider of configured) {
        if (!byProvider.has(provider) || seen.has(provider)) continue
        ordered.push({ provider, entries: byProvider.get(provider) })
        seen.add(provider)
      }
      for (const [provider, entries] of byProvider) {
        if (seen.has(provider)) continue
        ordered.push({ provider, entries })
        seen.add(provider)
      }
      return ordered
    }

    /**
     * Move one provider to the position of another inside its variant, the
     * drag-and-drop semantics of the routing settings page. Returns the next
     * routes array, or null when either provider is unknown or nothing moves.
     */
    function reorderRoute(routes, row, provider, targetProvider) {
      const ordered = effectiveOrder(row, routes).map(entry => entry.provider)
      const from = ordered.indexOf(provider)
      const to = ordered.indexOf(targetProvider)
      if (from < 0 || to < 0 || from === to) return null
      const next = [...ordered]
      next.splice(from, 1)
      next.splice(to, 0, provider)
      const nextRoutes = routes.filter(item => item.variant !== row.key)
      nextRoutes.push({ variant: row.key, name: row.name, providers: next })
      return nextRoutes
    }

    /** Write one routing patch (routingEnabled / routes) through the config form. */
    async function writeRouting(form, patch) {
      const snapshot = form.getSnapshot()
      const value = snapshot !== null && snapshot !== undefined && snapshot.value !== undefined
        ? snapshot.value
        : (snapshot !== null && snapshot !== undefined ? snapshot : {})
      const ops = []
      if (Object.prototype.hasOwnProperty.call(patch, 'routingEnabled')) {
        ops.push({ op: 'set', path: ['routingEnabled'], value: patch.routingEnabled === true })
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'routes')) {
        ops.push({ op: 'set', path: ['routes'], value: normalizeRoutes(patch.routes) })
      }
      if (ops.length === 0) return true
      const revision = typeof snapshot?.revision === 'number' && Number.isFinite(snapshot.revision) ? snapshot.revision : undefined
      const accepted = revision === undefined ? await form.mutate(ops) : await form.mutate(ops, revision)
      return accepted === true
    }

    /** Broadcast a routing change so other open pages / pickers re-read the config. */
    function announceRoutingChanged() {
      try {
        if (typeof window !== 'undefined' && window !== null && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
          window.dispatchEvent(new Event('dsh-model-crew-routing-changed'))
        }
      } catch {
        // Broadcasting is best-effort.
      }
    }

    /**
     * Settings page: per model variant, arrange the provider order the router
     * tries. Lives in the `settings.section` slot (id `model-crew-routing`).
     */
    function RoutingSettingsPage(props) {
      const { t, form, remote, locale, accountFace } = props
      const snapshot = useFormSnapshot(form)
      const catalogStore = catalogStoreFor(remote)
      const catalog = React.useSyncExternalStore(catalogStore.subscribe, catalogStore.getSnapshot)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [revision, setRevision] = React.useState(0)
      const [drag, setDrag] = React.useState(null)
      const hiddenSet = useHiddenModels()

      React.useEffect(() => {
        void catalogStore.ensure()
        return catalogStore.activate()
      }, [catalogStore])
      React.useEffect(() => {
        const onChanged = () => setRevision(value => value + 1)
        try {
          if (typeof window !== 'undefined' && window !== null) window.addEventListener('dsh-model-crew-routing-changed', onChanged)
        } catch { /* ignore */ }
        return () => {
          try {
            if (typeof window !== 'undefined' && window !== null) window.removeEventListener('dsh-model-crew-routing-changed', onChanged)
          } catch { /* ignore */ }
        }
      }, [])

      const value = snapshot !== null && snapshot !== undefined && snapshot.value !== undefined ? snapshot.value : {}
      const enabled = value.routingEnabled !== false
      const routes = React.useMemo(() => normalizeRoutes(value.routes), [snapshot])
      const lock = Boolean(props.locked) || snapshot.status !== 'ready' || snapshot.writable !== true
      const rows = React.useMemo(() => variantRows(catalog.groups, hiddenSet), [catalog.groups, hiddenSet])

      const save = async patch => {
        if (lock) return
        setSaving(true)
        setError(null)
        try {
          const accepted = await writeRouting(form, patch)
          if (!accepted) setError(t('routingSaveFailed'))
          else announceRoutingChanged()
        } catch (failure) {
          setError(`${t('routingSaveFailed')}${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setSaving(false)
        }
      }

      const move = (row, provider, delta) => {
        const ordered = effectiveOrder(row, routes).map(entry => entry.provider)
        const at = ordered.indexOf(provider)
        const target = at + delta
        if (at < 0 || target < 0 || target >= ordered.length) return
        const next = [...ordered]
        next[at] = ordered[target]
        next[target] = provider
        const nextRoutes = routes.filter(item => item.variant !== row.key)
        nextRoutes.push({ variant: row.key, name: row.name, providers: next })
        void save({ routes: nextRoutes })
      }

      const beginDrag = (row, provider, event) => {
        if (lock || saving) return
        if (event !== null && event !== undefined && event.dataTransfer !== null && event.dataTransfer !== undefined) {
          try {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('text/plain', `${row.key}/${provider}`)
          } catch {
            // A host without a full DataTransfer still gets pointer reordering.
          }
        }
        setDrag({ variant: row.key, provider, over: null })
      }

      const overRow = (row, provider, event) => {
        if (drag === null || drag.variant !== row.key) return
        if (event !== null && event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        if (event !== null && event !== undefined && event.dataTransfer !== null && event.dataTransfer !== undefined) {
          try { event.dataTransfer.dropEffect = 'move' } catch { /* ignore */ }
        }
        if (drag.over !== provider) setDrag({ ...drag, over: provider })
      }

      const dropOn = (row, provider, event) => {
        if (event !== null && event !== undefined && typeof event.preventDefault === 'function') event.preventDefault()
        const current = drag
        setDrag(null)
        if (current === null || current.variant !== row.key || current.provider === provider) return
        const nextRoutes = reorderRoute(routes, row, current.provider, provider)
        if (nextRoutes !== null) void save({ routes: nextRoutes })
      }

      const toggle = () => { void save({ routingEnabled: !enabled }) }

      // Pause the family picker's automatic collapse of provider duplicates
      // while this page is open, so every provider offer stays visible and
      // selectable here (the picker itself keeps collapsing).
      React.useEffect(() => {
        try {
          if (typeof window !== 'undefined' && window !== null) window.__dshModelCrewRoutingPaused = true
        } catch { /* ignore */ }
        return () => {
          try {
            if (typeof window !== 'undefined' && window !== null) delete window.__dshModelCrewRoutingPaused
          } catch { /* ignore */ }
          announceRoutingChanged()
        }
      }, [])

      const loading = catalog.status === 'loading' || catalog.status === 'idle' || snapshot.status === 'loading'
      const failed = catalog.status === 'error'

      return h('div', { className: 'mrPage', 'data-routing-settings': '1' },
        h('style', null, CSS),
        h('p', { className: 'mrIntro' }, t('routingIntro')),
        h('div', { className: 'mrToolbar' },
          h('label', { className: 'mrToggle' },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              disabled: lock || saving,
              onChange: toggle,
            }),
            h('span', null, t('routingEnabled'))),
          saving ? h('span', { className: 'mrNote' }, t('mixSaving')) : null),
        error === null ? null : h('p', { className: 'mrNote mrErr', role: 'alert' }, error),
        lock ? h('p', { className: 'mrNote' }, snapshot.status === 'unavailable' ? t('mixUnavailable') : t('mixReadOnly')) : null,
        loading ? h('p', { className: 'mrNote' }, t('mixLoading')) : null,
        failed ? h('div', { className: 'mrNote' },
          h('span', null, t('catalogError')),
          h('button', { type: 'button', className: 'mrBtn', onClick: () => { void catalogStore.retry() } }, t('catalogRetry'))) : null,
        !loading && !failed && rows.length === 0 ? h('p', { className: 'mrEmpty' }, t('routingEmpty')) : null,
        h('details', { className: 'mrAdvanced' },
          h('summary', { className: 'mrSummary' }, t('routingAdvanced')),
          h('p', { className: 'mrNote' }, t('routingSimple')),
          rows.length > 0 ? h('p', { className: 'mrNote' }, t('routingDragHint')) : null,
          rows.map(row => {
          const ordered = effectiveOrder(row, routes)
          const multiple = ordered.length > 1
          return h('div', { key: row.key, className: 'mrGroup', 'data-variant': row.key },
            h('div', { className: 'mrGroupHead' },
              h('span', { className: 'mrGroupName', title: row.name }, row.name),
              h('span', { className: 'mrChip' }, multiple ? t('routingProviders', { count: String(ordered.length) }) : t('routingSingleProvider'))),
            h('div', { className: 'mrOrder' },
              ordered.map((group, index) => h('div', {
                key: group.provider,
                className: `mrRow${drag !== null && drag.variant === row.key && drag.provider === group.provider ? ' mrRowDragging' : ''}${drag !== null && drag.variant === row.key && drag.over === group.provider && drag.provider !== group.provider ? ' mrRowDrop' : ''}`,
                'data-provider': group.provider,
                draggable: !lock && !saving,
                title: t('routingDragHint'),
                onDragStart: event => beginDrag(row, group.provider, event),
                onDragOver: event => overRow(row, group.provider, event),
                onDrop: event => dropOn(row, group.provider, event),
                onDragEnd: () => setDrag(null),
              },
                h('span', { className: 'mrGrip', 'aria-hidden': 'true' }, '⋮⋮'),
                h('span', { className: 'mrIdx' }, String(index + 1)),
                h('span', { className: 'mrProv' }, group.entries[0].providerName,
                  group.entries[0].providerName !== group.provider ? h('span', { className: 'mrProvId' }, group.provider) : null,
                  group.entries.length > 1
                    ? h('span', { className: 'mrOffers' }, group.entries.map(entry => entry.model).join(' & '))
                    : null),
                h('span', { className: 'mrActions' },
                  h('button', {
                    type: 'button', className: 'mrMini', disabled: lock || saving || index === 0,
                    'aria-label': t('routingMoveUp', { provider: group.entries[0].providerName }),
                    onClick: () => move(row, group.provider, -1),
                  }, '↑'),
                  h('button', {
                    type: 'button', className: 'mrMini', disabled: lock || saving || index === ordered.length - 1,
                    'aria-label': t('routingMoveDown', { provider: group.entries[0].providerName }),
                    onClick: () => move(row, group.provider, 1),
                  }, '↓'))))))
          })))
    }

    /**
     * Whether the session's current model choice is the mixed route. The
     * `modelSelection` projection exposes `next` (the pending choice) and
     * `lastUsed` (the model a request last ran on); the trigger reflects `next`.
     */
    function mixedRouteSelected(selection) {
      const current = selection !== null && selection !== undefined
        ? (selection.next ?? selection.lastUsed)
        : undefined
      return current !== null && current !== undefined
        && current.provider === MIXED_PROVIDER && current.model === MIXED_MODEL
    }

    /** Strip a trailing account marker from a provider name or id. */
    function stripAccountSuffix(value) {
      return String(value === null || value === undefined ? '' : value)
        .replace(/[-_ ]?(?:account|账号|账户)\s*$/i, '')
        .trim()
    }

    /** Provider group → readable title (`deepseek-account` → `DeepSeek`, `cephalon` → its Chinese brand title). */
    function prettyGroupName(group) {
      if (group === null || group === undefined || typeof group !== 'object') return ''
      const rawName = typeof group.name === 'string' && group.name.trim() !== ''
        ? group.name.trim()
        : (typeof group.id === 'string' ? group.id : '')
      const stripped = stripAccountSuffix(rawName)
      const key = stripped.toLowerCase()
      if (Object.prototype.hasOwnProperty.call(GROUP_NAMES, key)) return GROUP_NAMES[key]
      const id = stripAccountSuffix(typeof group.id === 'string' ? group.id : '').toLowerCase()
      if (id !== '' && Object.prototype.hasOwnProperty.call(GROUP_NAMES, id)) return GROUP_NAMES[id]
      if (stripped !== '') return stripped
      return rawName
    }

    /** "¥9.53" / "$0.00" for one relay balance entry, or '' when unavailable. */
    function balanceTextOf(entry) {
      if (entry === undefined || entry === null || typeof entry !== 'object' || entry.status !== 'ok') return ''
      const amount = typeof entry.amount === 'number' ? entry.amount : Number(entry.amount)
      if (!Number.isFinite(amount)) return ''
      const symbol = entry.currency === 'CNY' ? '¥' : entry.currency === 'USD' ? '$' : ''
      return `${symbol}${amount.toFixed(2)}`
    }

    /**
     * Readable balance text from one `remote.account.getBalance` result, or null
     * when the account service returned no ready wallet. Pure; used by the store.
     */
    function accountBalanceText(result) {
      if (result === undefined || result === null || typeof result !== 'object' || result.ok !== true) return null
      const payload = result.value
      if (payload === null || payload === undefined || typeof payload !== 'object' || payload.status !== 'ready') return null
      const wallets = Array.isArray(payload.value) ? payload.value : []
      const wallet = wallets.find(entry => entry !== null && entry !== undefined && typeof entry === 'object')
      if (wallet === undefined) return null
      const amount = Number(wallet.balance)
      if (!Number.isFinite(amount)) return null
      const symbol = wallet.currency === 'CNY' ? '¥' : wallet.currency === 'USD' ? '$' : ''
      return `${symbol}${amount.toFixed(2)}`
    }

    /** Active UI language for account balance calls, preferring the injected locale. */
    function accountLocaleOf(locale) {
      try {
        if (locale !== null && locale !== undefined && typeof locale.getSnapshot === 'function') {
          const snapshot = locale.getSnapshot()
          if (snapshot !== null && snapshot !== undefined && typeof snapshot.active === 'string' && snapshot.active !== '') {
            return snapshot.active
          }
        }
      } catch {
        // Fall through to the browser language.
      }
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language !== '') {
          return navigator.language
        }
      } catch {
        // Ignore environments without a navigator.
      }
      return 'zh-CN'
    }

    /** Balance caption for one group: account balance only for `deepseek-account`. */
    function groupBalanceText(group, balanceState) {
      if (group === null || group === undefined || typeof group !== 'object') return ''
      if (group.id === DEEPSEEK_ACCOUNT) {
        return balanceState !== null && balanceState !== undefined && typeof balanceState.account === 'string'
          ? balanceState.account
          : ''
      }
      const balances = balanceState !== null && balanceState !== undefined
        && balanceState.balances !== null && typeof balanceState.balances === 'object'
        ? balanceState.balances
        : {}
      return balanceTextOf(balances[group.id])
    }

    // ---------------------------------------------------------------------------
    // Chief priority — MIRROR of index.js PRIORITY_ORDER
    // ---------------------------------------------------------------------------

    /**
     * Chief / routing priority order the user asked for: Gemini first, then Grok,
     * then DeepSeek Pro, DeepSeek Flash and the rest of the table. Lower index wins;
     * models outside the table rank last and keep tick order (ties keep the earlier
     * entry in the mix).
     *
     * IMPORTANT: this exact list is a verbatim mirror of `PRIORITY_ORDER` in
     * `index.js`; the integration test asserts both copies agree. Keep them in sync
     * (same regexes, same order, same flags).
     */
    const PRIORITY_ORDER = [
      /gemini[-_ ]?4[-_ ]?neon/i,
      /gemini[-_ ]?4[-_ ]?carbon/i,
      /gemini[-_ ]?4[-_ ]?hydrogen/i,
      /gemini[-_ ]?3/i,
      /grok[-_ ]?5/i,
      /grok[-_ ]?4/i,
      /deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?pro/i,
      /deepseek[-_ ]?(v4(\.\d+)?[-_ ]?)?flash/i,
      /gpt[-_ ]?6\.2[-_ ]?astra/i,
      /gpt[-_ ]?6\.2[-_ ]?sol/i,
      /gpt[-_ ]?6\.1[-_ ]?sol/i,
      /gpt[-_ ]?6[-_ ]?astra/i,
      /gpt[-_ ]?6[-_ ]?sol/i,
      /claude[-_ ]?opus[-_ ]?5\.5/i,
      /claude[-_ ]?fable[-_ ]?5\.1/i,
      /claude[-_ ]?opus[-_ ]?5/i,
      /claude[-_ ]?sonnet[-_ ]?5\.5/i,
      /claude[-_ ]?haiku[-_ ]?5\.5/i,
      /kimi[-_ ]?k3\.1[-_ ]?pro/i,
      /kimi[-_ ]?k3/i,
      /kimi[-_ ]?k2/i,
      /qwen[-_ ]?3\.6[-_ ]?max/i,
      /qwen[-_ ]?3\.6/i,
      /qwen[-_ ]?3/i,
      /glm[-_ ]?5\.3[-_ ]?flashx/i,
      /glm[-_ ]?5\.3/i,
      /glm[-_ ]?5\.2/i,
      /gpt[-_ ]?5\.6/i,
      /gpt[-_ ]?5/i,
      /^o3/i,
      /^o4[-_ ]?mini/i,
    ]

    /** Index of one model id in PRIORITY_ORDER (lower = preferred; table length = unranked). */
    function priorityOf(modelId) {
      const id = String(modelId === undefined || modelId === null ? '' : modelId)
      for (let index = 0; index < PRIORITY_ORDER.length; index += 1) {
        if (PRIORITY_ORDER[index].test(id)) return index
      }
      return PRIORITY_ORDER.length
    }

    /** Model id of one mix entry (objects carry `model`; bare strings are accepted too). */
    function modelIdOfMixEntry(entry) {
      if (typeof entry === 'string') return entry
      if (entry === null || entry === undefined || typeof entry !== 'object') return ''
      return typeof entry.model === 'string' ? entry.model : ''
    }

    /**
     * The orchestrator ("chief") of one mix: the entry with the lowest priority index
     * in PRIORITY_ORDER; ties keep the earlier entry in the mix list. Returns the
     * original mix element (object or string) or undefined for an empty mix.
     */
    function chiefOf(mix) {
      if (!Array.isArray(mix) || mix.length === 0) return undefined
      let best = mix[0]
      let bestPriority = priorityOf(modelIdOfMixEntry(best))
      for (let index = 1; index < mix.length; index += 1) {
        const candidate = mix[index]
        const priority = priorityOf(modelIdOfMixEntry(candidate))
        if (priority < bestPriority) {
          best = candidate
          bestPriority = priority
        }
      }
      return best
    }

    /**
     * Up to `limit` (default 2) recommended models for the one-tap "Pick for me"
     * action: the highest-priority chat models in the visible catalog, one entry
     * per model variant, in priority order. The mixed pseudo-provider, hidden
     * models, empty groups and non-chat models are skipped. Returns plain roster
     * entries with no effort so the model's own default applies.
     */
    function recommendedModels(groups, limit = 2) {
      const max = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 2
      const candidates = []
      let order = 0
      for (const group of filterGroups(groups, '')) {
        for (const model of modelsOf(group)) {
          candidates.push({ group, model, priority: priorityOf(model.id), order })
          order += 1
        }
      }
      candidates.sort((left, right) => left.priority - right.priority || left.order - right.order)
      const seen = new Set()
      const picks = []
      for (const candidate of candidates) {
        const variant = describeVariant(candidate.model.id, modelName(candidate.model)).key
        if (seen.has(variant)) continue
        seen.add(variant)
        picks.push({ provider: candidate.group.id, model: candidate.model.id, effort: '' })
        if (picks.length >= max) break
      }
      return picks
    }

    // ---------------------------------------------------------------------------
    // Catalog search
    // ---------------------------------------------------------------------------

    /**
     * Filter catalog groups for a search query. Matching is case-insensitive over
     * model id/name and provider id/name (plus the readable provider title shown in
     * the UI); groups with no matching models are hidden; the mixed route's pseudo
     * provider never appears. A blank query returns every non-empty group unchanged.
     */
    function filterGroups(groups, query) {
      const list = Array.isArray(groups) ? groups : []
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      const result = []
      for (const group of list) {
        if (group === null || group === undefined || typeof group !== 'object' || isMixedRoute(group)) continue
        const original = modelsOf(group)
        const models = original.filter(isChatModel)
        if (models.length === 0) continue
        if (needle === '') {
          result.push(models.length === original.length ? group : { ...group, models })
          continue
        }
        const providerHaystack = [
          typeof group.id === 'string' ? group.id : '',
          typeof group.name === 'string' ? group.name : '',
          prettyGroupName(group),
        ].join('\u0000').toLowerCase()
        if (providerHaystack.includes(needle)) {
          result.push(models.length === original.length ? group : { ...group, models })
          continue
        }
        const matched = models.filter(model => {
          const id = typeof model.id === 'string' ? model.id : ''
          const name = typeof model.name === 'string' ? model.name : ''
          return id.toLowerCase().includes(needle) || name.toLowerCase().includes(needle)
        })
        if (matched.length > 0) result.push({ ...group, models: matched })
      }
      return result
    }

    /**
     * Ordering API published by `dsh-model-family-picker` while it is applied.
     * When present the panel mirrors that picker's family grouping, row order and
     * display names, so the tick list reads in the same order as the model list
     * the user just looked at. When it is absent (shipped selector active) the
     * panel keeps its provider-grouped view.
     */
    function familyOrderApi() {
      if (typeof window === 'undefined' || window === null) return undefined
      const api = window.__dshModelFamilyPicker
      return api !== null && api !== undefined && typeof api.orderGroups === 'function' ? api : undefined
    }

    /**
     * Build the family-grouped catalog view from the family picker API. Returns
     * null when the API is absent, malformed or yields no families, in which
     * case the caller falls back to the provider view.
     */
    function familyViewOf(groups) {
      const api = familyOrderApi()
      if (api === undefined) return null
      try {
        const ordered = api.orderGroups(groups)
        if (!Array.isArray(ordered)) return null
        const result = []
        for (const entry of ordered) {
          if (entry === null || entry === undefined || typeof entry !== 'object') continue
          const family = typeof entry.family === 'string' ? entry.family : ''
          const choices = []
          for (const choice of Array.isArray(entry.choices) ? entry.choices : []) {
            if (choice === null || choice === undefined || typeof choice !== 'object') continue
            const group = choice.group
            const model = choice.model
            if (group === null || group === undefined || typeof group !== 'object') continue
            if (model === null || model === undefined || typeof model !== 'object') continue
            choices.push({
              group,
              model,
              display: typeof choice.display === 'string' && choice.display !== '' ? choice.display : modelName(model),
              routed: choice.routed === true,
              variantKey: typeof choice.variantKey === 'string' ? choice.variantKey : '',
              providers: Array.isArray(choice.providers) ? choice.providers : [],
            })
          }
          if (choices.length > 0) result.push({ family, choices })
        }
        return result.length > 0 ? result : null
      } catch {
        // A broken or stale picker API must never break the roster panel.
        return null
      }
    }

    /**
     * Filter the family view by the same local search rules as `filterGroups`:
     * model display/id/name, provider id/name/title and family name, all
     * case-insensitive; families with no matching row disappear. A blank query
     * returns the view unchanged.
     */
    function filterFamilies(families, query) {
      const list = Array.isArray(families) ? families : []
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      const result = []
      for (const entry of list) {
        if (entry === null || entry === undefined || typeof entry !== 'object') continue
        const family = typeof entry.family === 'string' ? entry.family : ''
        const choices = Array.isArray(entry.choices) ? entry.choices : []
        if (choices.length === 0) continue
        if (needle === '') {
          result.push(entry)
          continue
        }
        const matched = choices.filter(choice => {
          const group = choice.group
          const model = choice.model
          const hay = [
            choice.display,
            family,
            typeof model.id === 'string' ? model.id : '',
            typeof model.name === 'string' ? model.name : '',
            typeof group.id === 'string' ? group.id : '',
            typeof group.name === 'string' ? group.name : '',
            prettyGroupName(group),
          ].join('\u0000').toLowerCase()
          return hay.includes(needle)
        })
        if (matched.length > 0) result.push({ ...entry, choices: matched })
      }
      return result
    }

    /**
     * Ticked models that have no selectable row in the current catalog: either the
     * model disappeared from its provider's catalog, or it is a non-chat entry that
     * `isChatModel` hides from the picker. The result preserves the mix order and
     * de-duplicates by route; only chat models in `groups` count as present, so the
     * same answer holds for raw and already-normalized catalog groups.
     *
     * @param {Array<{provider: string, model: string, effort?: string}>} mix - ticked models.
     * @param {Array<object>} groups - catalog provider groups.
     * @returns {Array<{provider: string, model: string, effort: string}>} orphan entries.
     */
    function orphanModels(mix, groups) {
      const present = new Set()
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || group === undefined || typeof group !== 'object' || isMixedRoute(group)) continue
        const groupId = typeof group.id === 'string' ? group.id : ''
        if (groupId === '') continue
        for (const model of modelsOf(group)) {
          if (!isChatModel(model)) continue
          const modelId = typeof model.id === 'string' ? model.id : ''
          if (modelId === '') continue
          present.add(routeKey(groupId, modelId))
        }
      }
      const seen = new Set()
      const orphans = []
      for (const item of Array.isArray(mix) ? mix : []) {
        if (item === null || item === undefined || typeof item !== 'object') continue
        const provider = typeof item.provider === 'string' ? item.provider : ''
        const model = typeof item.model === 'string' ? item.model : ''
        if (provider === '' || model === '') continue
        const route = routeKey(provider, model)
        if (present.has(route) || seen.has(route)) continue
        seen.add(route)
        orphans.push({
          provider,
          model,
          effort: typeof item.effort === 'string' ? item.effort : '',
        })
      }
      return orphans
    }

    // ---------------------------------------------------------------------------
    // Semantic sessions equality
    // ---------------------------------------------------------------------------

    /**
     * Canonical view used by `sameSessions`: entries normalized, one entry per
     * session id (first wins), sorted by session id; models stay in their stored
     * order (tick order breaks priority ties, so model order is significant).
     */
    function canonicalSessions(value) {
      let raw
      if (Array.isArray(value)) raw = value
      else if (value !== null && value !== undefined && typeof value === 'object') {
        if (value.value !== null && value.value !== undefined && typeof value.value === 'object') raw = value.value.sessions
        else raw = value.sessions
      }
      const normalized = normalizeSessions(raw)
      const byId = new Map()
      for (const entry of normalized) {
        if (!byId.has(entry.sessionId)) byId.set(entry.sessionId, entry)
      }
      return [...byId.keys()].sort().map(id => byId.get(id))
    }

    /**
     * Whether two sessions values describe the same mix data. Comparison is
     * semantic: unknown fields are ignored, session entries are order-insensitive
     * (one mix per session), and model order inside a session is preserved.
     * Accepts raw sessions arrays or config snapshots.
     */
    function sameSessions(left, right) {
      if (left === right) return true
      const a = canonicalSessions(left)
      const b = canonicalSessions(right)
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        const x = a[i]
        const y = b[i]
        if (x.sessionId !== y.sessionId || x.models.length !== y.models.length) return false
        for (let j = 0; j < x.models.length; j += 1) {
          if (x.models[j].provider !== y.models[j].provider
            || x.models[j].model !== y.models[j].model
            || x.models[j].effort !== y.models[j].effort) return false
        }
      }
      return true
    }

    // ---------------------------------------------------------------------------
    // Real codex slider state
    // ---------------------------------------------------------------------------

    /**
     * Directory snapshot shaped exactly like the real model directory, so the
     * `dsh-codex-effort-slider` component can run on it unchanged.
     *
     * @param {Array<{id: string, name: string}>} stops - the model's advertised stops.
     * @param {string} activeId - the currently effective stop id.
     * @param {{groupName?: string, modelName?: string}|Function} [labels] - localized
     *   names for the synthetic group/model, or a translate function
     *   `t(key)` accepting `mixLabel` / `mixRouteName`; defaults to the English
     *   dictionary values.
     * @returns {object} the state object handed to the codex slider.
     */
    function inlineMixState(stops, activeId, labels) {
      const offered = []
      const seen = new Set()
      for (const stop of Array.isArray(stops) ? stops : []) {
        if (stop === null || stop === undefined || typeof stop !== 'object') continue
        const id = typeof stop.id === 'string' ? stop.id : ''
        if (id === '' || seen.has(id)) continue
        seen.add(id)
        offered.push({ id, name: typeof stop.name === 'string' && stop.name !== '' ? stop.name : id })
      }
      const ids = offered.map(stop => stop.id)
      let active = ''
      if (typeof activeId === 'string' && activeId !== '' && ids.includes(activeId)) active = activeId
      else if (typeof activeId === 'number' && Number.isFinite(activeId)) {
        const at = Math.max(0, Math.min(ids.length - 1, Math.trunc(activeId)))
        active = ids[at] === undefined ? '' : ids[at]
      } else if (ids.length > 0) active = ids[0]
      else if (typeof activeId === 'string') active = activeId
      let info = labels !== null && labels !== undefined && typeof labels === 'object' ? labels : {}
      if (typeof labels === 'function') {
        try {
          info = { groupName: labels('mixLabel'), modelName: labels('mixRouteName') }
        } catch {
          info = {}
        }
      }
      const groupName = typeof info.groupName === 'string' && info.groupName !== '' ? info.groupName : en.mixLabel
      const modelNameText = typeof info.modelName === 'string' && info.modelName !== '' ? info.modelName : en.mixRouteName
      return {
        status: 'ready',
        current: { provider: MIXED_PROVIDER, model: MIXED_MODEL, reasoningEffort: active },
        groups: [{
          id: MIXED_PROVIDER,
          name: groupName,
          models: [{
            id: MIXED_MODEL,
            name: modelNameText,
            reasoning: { efforts: offered, defaultEffort: active },
          }],
        }],
        failures: [],
        pending: null,
        error: null,
        retainedEffort: undefined,
      }
    }

    // ---------------------------------------------------------------------------
    // Optimistic, single-flight write queue
    // ---------------------------------------------------------------------------

    /** Run one pending action over a sessions array; broken actions are skipped. */
    function applyAction(action, sessions) {
      try {
        const next = action(sessions)
        return Array.isArray(next) ? normalizeSessions(next) : sessions
      } catch {
        return sessions
      }
    }

    /** Replay an ordered list of pending actions over a base sessions array. */
    function replayActions(actions, base) {
      let sessions = base
      for (const action of actions) sessions = applyAction(action, sessions)
      return sessions
    }

    /** A finite numeric snapshot revision, or undefined when the form carries none. */
    function revisionOf(snapshot) {
      if (snapshot === null || snapshot === undefined || typeof snapshot !== 'object') return undefined
      return typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)
        ? snapshot.revision
        : undefined
    }

    /**
     * Create the optimistic, single-flight write queue for one ConfigForm.
     *
     * Each user gesture is dispatched as a pure `action(sessions) => nextSessions`.
     * The writer applies it to the latest desired value immediately (optimistic
     * overlay) and serializes writes so only one `form.mutate` is ever in flight.
     *
     * Commit rules (revision-safe, no lost updates):
     *   · Right before every `mutate`, `form.getSnapshot()` is read again. Its
     *     sessions are the base and its numeric `revision` is passed as
     *     `expectedRevision`; every unconfirmed action is replayed onto that base
     *     to compute the exact value sent. The revision is omitted only when the
     *     form provides no numeric revision at all (fallback).
     *   · When the writer is idle (no pending action, no write in flight), the next
     *     action is applied to a freshly read snapshot, never to a cached base.
     *   · Actions dispatched while a write is in flight are appended to the same
     *     pending queue; the desired value is recomputed from the last accepted
     *     write's base (or the fresh snapshot) plus every unconfirmed action, and
     *     the next write commits that merged value.
     *   · A `false` result (revision conflict or rejection) re-reads the snapshot,
     *     replays all outstanding actions onto the latest sessions and retries once
     *     with the new revision. A second failure, or a thrown mutation, clears the
     *     optimistic overlay, sets `error` and lets the UI fall back to host values.
     *   · `awaiting` remembers the value of an accepted write whose snapshot has not
     *     been observed yet: the overlay stays on it (no flicker back to stale host
     *     data) and the next commit builds on it until the snapshot catches up.
     *
     * `getState()` / `getSnapshot()` return:
     *   { host, sessions, pending, desired, saving, error }
     *   host      last observed host sessions (normalized)
     *   sessions  what the panel should render: `desired ?? host`
     *   pending   alias of `desired` (optimistic overlay, null when showing host values)
     *   desired   the same optimistic overlay under its canonical name
     *   saving    true while a write is in flight (or queued)
     *   error     null | { kind: 'conflict' } | { kind: 'failed', message }
     *
     * `dispatch(action)` returns whether the action changed the desired value.
     * `sync()` adopts a new host snapshot (call when the form snapshot changes);
     * `whenIdle()` resolves once nothing is pending or in flight.
     *
     * Lifecycle: `attach()` / `detach()` are the component's mount lifecycle and are
     * StrictMode-safe — React's setup→cleanup→setup effect replay calls detach then
     * attach again, and the writer revives. `detach()` stops notifying listeners
     * (listeners are cleared, later state updates are silent, so no setState after
     * unmount) and returns a promise that settles after already-queued writes drain,
     * so a click followed by closing the menu is not lost. `dispose()` is the final
     * teardown (tests / host teardown): it detaches AND ignores any later dispatch.
     * `subscribe()` still works while detached, so a StrictMode remount can
     * re-subscribe before `attach()` runs; it is refused only after `dispose()`.
     *
     * @param {{form: object}} options - `form` needs `getSnapshot()` and `mutate()`.
     * @returns {object} writer facade.
     */
    function createMixWriter(options) {
      const form = options !== null && options !== undefined ? options.form : undefined
      if (form === null || form === undefined
        || typeof form.getSnapshot !== 'function' || typeof form.mutate !== 'function') {
        throw new TypeError('createMixWriter needs a config form with getSnapshot() and mutate()')
      }

      let disposed = false
      /** Temporarily detached (component unmounted / StrictMode effect replay). */
      let released = false
      const listeners = new Set()
      /** Unconfirmed actions, oldest first. Includes the batch currently in flight. */
      let queue = []
      /** Last accepted write whose value the form snapshot has not shown yet. */
      let awaiting = null
      /** Last observed host sessions (normalized). */
      let host = readHost()
      /** Optimistic overlay; null means the panel renders host sessions. */
      let desired = null
      let saving = false
      let inFlight = false
      let retried = false
      let error = null
      let idleWaiters = []

      let state = buildState()

      function readSnapshot() {
        try {
          return form.getSnapshot()
        } catch {
          return undefined
        }
      }

      function readHost() {
        return entriesOf(readSnapshot())
      }

      function buildState() {
        return {
          host,
          sessions: desired !== null ? desired : host,
          pending: desired,
          desired,
          saving,
          error,
        }
      }

      function publish() {
        const next = buildState()
        if (state !== null
          && next.host === state.host
          && next.sessions === state.sessions
          && next.pending === state.pending
          && next.desired === state.desired
          && next.saving === state.saving
          && next.error === state.error) return
        state = next
        if (disposed || released) return
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // One broken subscriber must not break the queue.
          }
        }
      }

      /** Update the overlay, notifying only when its content actually changed. */
      function setDesired(next) {
        if (next === desired) return
        const same = next !== null && desired !== null && sameSessions(next, desired)
        desired = next
        if (!same) publish()
      }

      function resolveIdle() {
        if (inFlight || queue.length > 0) return
        const waiters = idleWaiters
        idleWaiters = []
        for (const resolve of waiters) {
          try {
            resolve()
          } catch {
            // Ignore a broken waiter.
          }
        }
      }

      /**
       * Re-read the form snapshot and decide the base for the next action/write.
       * Normally the fresh snapshot is the base. While an accepted write is still
       * invisible in the snapshot (`awaiting`, snapshot unchanged since before that
       * write), the accepted value is used as the base so the next write builds on
       * it; if the snapshot moved to some other value, that newer host state wins.
       */
      function resolveBase() {
        const snapshot = readSnapshot()
        const revision = revisionOf(snapshot)
        const fresh = entriesOf(snapshot)
        let base = fresh
        if (awaiting !== null) {
          if (sameSessions(fresh, awaiting)) {
            awaiting = null
            host = fresh
          } else if (!sameSessions(fresh, host)) {
            awaiting = null
            host = fresh
          } else {
            base = awaiting
            host = fresh
          }
        } else {
          host = fresh
        }
        return { base, revision, fresh }
      }

      /** Compute the value for the next write from a fresh snapshot + all pending actions. */
      function prepareAttempt() {
        const { base, revision } = resolveBase()
        const value = replayActions(queue, base)
        setDesired(value)
        return { value, revision }
      }

      function fail(nextError) {
        queue = []
        awaiting = null
        retried = false
        desired = null
        error = nextError
        host = readHost()
      }

      async function flush() {
        if (inFlight) return
        inFlight = true
        saving = true
        publish()
        try {
          while (queue.length > 0) {
            const batch = queue.slice()
            const attempt = prepareAttempt()
            const value = attempt.value
            const revision = attempt.revision
            const ops = [{ op: 'set', path: ['sessions'], value }]
            let accepted
            try {
              accepted = revision === undefined
                ? await form.mutate(ops)
                : await form.mutate(ops, revision)
            } catch (failure) {
              fail({ kind: 'failed', message: messageOf(failure) })
              return
            }
            if (accepted === true) {
              queue.splice(0, batch.length)
              retried = false
              error = null
              const fresh = readHost()
              if (sameSessions(fresh, value)) {
                awaiting = null
                host = fresh
                setDesired(queue.length > 0 ? replayActions(queue, fresh) : null)
              } else {
                awaiting = value
                setDesired(queue.length > 0 ? replayActions(queue, value) : value)
              }
              publish()
              continue
            }
            if (!retried) {
              retried = true
              awaiting = null
              const latest = readHost()
              host = latest
              setDesired(replayActions(queue, latest))
              publish()
              continue
            }
            fail({ kind: 'conflict' })
            return
          }
        } finally {
          inFlight = false
          saving = false
          publish()
          resolveIdle()
        }
      }

      function dispatch(action) {
        if (disposed || typeof action !== 'function') return false
        if (queue.length === 0 && !inFlight) {
          // Idle: never reuse a cached base — read the live snapshot first.
          const { base } = resolveBase()
          const next = applyAction(action, base)
          if (sameSessions(next, base)) {
            publish()
            return false
          }
          queue = [action]
          error = null
          desired = next
          publish()
          void flush()
          return true
        }
        // Pending / in flight: extend the desired value (accepted base + all actions).
        const current = desired !== null ? desired : resolveBase().base
        const next = applyAction(action, current)
        if (sameSessions(next, current)) return false
        queue.push(action)
        error = null
        desired = next
        publish()
        if (!inFlight) void flush()
        return true
      }

      function sync() {
        if (disposed) return
        const fresh = readHost()
        const changedHost = !sameSessions(fresh, host)
        if (awaiting !== null) {
          if (sameSessions(fresh, awaiting)) {
            awaiting = null
            host = fresh
          } else if (changedHost) {
            awaiting = null
            host = fresh
          } else {
            // Snapshot is still the pre-write value; keep the accepted overlay.
            return
          }
          if (!inFlight) {
            setDesired(queue.length > 0 ? replayActions(queue, fresh) : null)
          }
          publish()
          return
        }
        host = fresh
        if (changedHost) {
          if (!inFlight && queue.length > 0) setDesired(replayActions(queue, fresh))
          publish()
        }
      }

      function whenIdle() {
        if (!inFlight && queue.length === 0) return Promise.resolve()
        if (!inFlight && queue.length > 0) void flush()
        return new Promise(resolve => { idleWaiters.push(resolve) })
      }

      /** Re-arm a component mount (idempotent; pairs with detach for StrictMode). */
      function attach() {
        if (disposed) return
        released = false
        // A write may have settled while detached; let current subscribers re-read.
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // One broken subscriber must not break the queue.
          }
        }
      }

      /**
       * Component unmount: stop notifying, drop subscribers, let queued writes drain
       * silently. Recoverable through attach() so React StrictMode's effect replay
       * never kills the queue.
       */
      function detach() {
        released = true
        listeners.clear()
        return whenIdle()
      }

      /** Final teardown: detach and refuse any later dispatch. */
      function dispose() {
        disposed = true
        released = true
        listeners.clear()
        return whenIdle()
      }

      function subscribe(listener) {
        if (typeof listener !== 'function') return () => {}
        if (disposed) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      function getState() {
        return state
      }

      host = readHost()
      state = buildState()

      return {
        getState,
        getSnapshot: getState,
        subscribe,
        dispatch,
        sync,
        whenIdle,
        attach,
        detach,
        dispose,
      }
    }

    // ---------------------------------------------------------------------------
    // Catalog cache (module-level, TTL + in-flight de-duplication)
    // ---------------------------------------------------------------------------

    /** Lazy `remote.models.catalog` reader; undefined when the namespace is absent. */
    function catalogFetcherOf(remote) {
      try {
        if (remote !== null && remote !== undefined
          && remote.models !== null && remote.models !== undefined
          && typeof remote.models.catalog === 'function') {
          return () => remote.models.catalog()
        }
      } catch {
        // A remote face without the models namespace behaves as unavailable.
      }
      return undefined
    }

    /** Normalize one catalog response's `failures` list into `{id, name, message}` rows. */
    function normalizeCatalogFailures(value) {
      const source = value !== null && value !== undefined && typeof value === 'object' && Array.isArray(value.failures)
        ? value.failures
        : []
      const failures = []
      for (const failure of source) {
        if (failure === null || failure === undefined || typeof failure !== 'object') continue
        const id = typeof failure.id === 'string' ? failure.id : ''
        const name = typeof failure.name === 'string' ? failure.name : ''
        const message = typeof failure.message === 'string' ? failure.message : ''
        if (id === '' && name === '') continue
        failures.push({ id, name, message })
      }
      return failures
    }

    /**
     * Normalize one catalog response into non-empty, non-mixed, chat-only provider
     * groups. The mixed route's pseudo provider and obvious non-chat endpoints
     * (embeddings, rerankers, audio, moderation) are excluded here.
     */
    function normalizeCatalogGroups(value) {
      const source = value !== null && value !== undefined && typeof value === 'object' && Array.isArray(value.groups)
        ? value.groups
        : []
      const groups = []
      for (const group of source) {
        if (group === null || group === undefined || typeof group !== 'object' || isMixedRoute(group)) continue
        const id = typeof group.id === 'string' ? group.id : ''
        if (id === '') continue
        const models = modelsOf(group).filter(isChatModel)
        if (models.length === 0) continue
        groups.push({
          ...group,
          id,
          name: typeof group.name === 'string' ? group.name : '',
          models,
        })
      }
      return groups
    }

    /**
     * Create one catalog cache. It keeps the last good groups across refreshes,
     * allows only one catalog read at a time, refreshes in the background once the
     * TTL expires, and re-reads a first empty result up to `maxEmptyRetries` times
     * after `emptyRetryDelayMs`.
     *
     * State: { status: 'idle'|'loading'|'ready'|'error', groups, failures, error,
     *          refreshing, fetchedAt, attemptedAt }
     *   · loading only while there is nothing to show yet;
     *   · ready with groups while a stale refresh runs (rows stay mounted);
     *   · ready + error when a refresh failed but cached groups survived;
     *   · error when the last read failed with no cached groups.
     * `failures` keeps the catalog's per-provider failure rows ({id, name, message})
     * for the panel's non-blocking "partial catalog" warning.
     *
     * `ensure()` is called when the panel becomes visible (TTL/error aware);
     * `retry()` is the explicit retry button (bypasses TTL). `activate()` returns
     * a deactivator that cancels the delayed empty-catalog timer when the last
     * panel unmounts.
     *
     * @param {object} [options] - `{ remote, catalog, now, setTimeout, clearTimeout,
     *   ttlMs, emptyRetryDelayMs, maxEmptyRetries }`; the injection points exist
     *   for offline tests.
     * @returns {object} catalog store facade.
     */
    function createCatalogStore(options) {
      const config = options !== null && options !== undefined && typeof options === 'object' ? options : {}
      const remote = config.remote
      const catalog = typeof config.catalog === 'function'
        ? config.catalog
        : catalogFetcherOf(remote)
      const now = typeof config.now === 'function' ? config.now : () => Date.now()
      const schedule = typeof config.setTimeout === 'function'
        ? config.setTimeout
        : (fn, ms) => setTimeout(fn, ms)
      const cancel = typeof config.clearTimeout === 'function'
        ? config.clearTimeout
        : handle => clearTimeout(handle)
      const ttlMs = typeof config.ttlMs === 'number' ? config.ttlMs : CATALOG_TTL_MS
      const emptyRetryDelayMs = typeof config.emptyRetryDelayMs === 'number'
        ? config.emptyRetryDelayMs
        : CATALOG_EMPTY_RETRY_MS
      const maxEmptyRetries = typeof config.maxEmptyRetries === 'number'
        ? config.maxEmptyRetries
        : CATALOG_EMPTY_MAX_RETRIES

      let state = {
        status: 'idle',
        groups: [],
        failures: [],
        error: null,
        refreshing: false,
        fetchedAt: undefined,
        attemptedAt: undefined,
      }
      let inFlight
      let retryTimer
      let emptyRetries = 0
      let activeCount = 0
      let everActivated = false
      let disposed = false
      const listeners = new Set()

      function publish(next) {
        state = next
        if (disposed) return
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // Ignore broken subscribers.
          }
        }
      }

      function cancelRetry() {
        if (retryTimer === undefined) return
        try {
          cancel(retryTimer)
        } catch {
          // Ignore a stale timer handle.
        }
        retryTimer = undefined
      }

      function canSchedule() {
        return !disposed && (activeCount > 0 || !everActivated)
      }

      /** Schedule one delayed re-read of an empty catalog while budget remains. */
      function scheduleEmptyRetry() {
        if (retryTimer !== undefined || emptyRetries >= maxEmptyRetries || !canSchedule()) return
        retryTimer = schedule(() => {
          retryTimer = undefined
          if (disposed) return
          emptyRetries += 1
          void startFetch(false)
        }, emptyRetryDelayMs)
      }

      function startFetch(resetBudget) {
        if (inFlight !== undefined) return inFlight
        if (disposed) return Promise.resolve()
        if (resetBudget) emptyRetries = 0
        cancelRetry()
        const hadGroups = state.groups.length > 0
        const hadResult = state.fetchedAt !== undefined
        publish({
          ...state,
          status: hadResult || hadGroups ? 'ready' : 'loading',
          refreshing: true,
          error: null,
        })
        // Create the settlement promise first and publish `inFlight` before starting
        // the read, so the catalog request leaves synchronously and a concurrent call
        // always joins it (no duplicate read, no stuck in-flight slot).
        let settle
        const operation = new Promise(resolve => { settle = resolve })
        inFlight = operation
        const run = async () => {
          try {
            if (catalog === undefined) throw new Error('')
            const response = await catalog()
            if (response === undefined || response === null || response.ok !== true) {
              const failure = response !== null && response !== undefined
                && response.error !== null && response.error !== undefined && typeof response.error === 'object'
                ? response.error
                : undefined
              const message = failure !== undefined && typeof failure.message === 'string'
                ? failure.message
                : (failure !== undefined && typeof failure.code === 'string' ? failure.code : '')
              throw new Error(message)
            }
            const value = response.value !== null && response.value !== undefined && typeof response.value === 'object'
              ? response.value
              : {}
            const groups = normalizeCatalogGroups(value)
            const failures = normalizeCatalogFailures(value)
            const settleAt = now()
            if (groups.length > 0) emptyRetries = 0
            publish({
              status: 'ready',
              groups,
              failures,
              error: null,
              refreshing: false,
              fetchedAt: settleAt,
              attemptedAt: settleAt,
            })
            if (groups.length === 0) scheduleEmptyRetry()
          } catch (failure) {
            const settleAt = now()
            const message = messageOf(failure)
            const current = state
            if (current.groups.length > 0) {
              // Cache survives a failed refresh; the panel shows a stale hint.
              publish({
                status: 'ready',
                groups: current.groups,
                failures: current.failures,
                error: message,
                refreshing: false,
                fetchedAt: current.fetchedAt,
                attemptedAt: settleAt,
              })
            } else {
              publish({
                status: 'error',
                groups: [],
                failures: [],
                error: message,
                refreshing: false,
                fetchedAt: current.fetchedAt,
                attemptedAt: settleAt,
              })
            }
          } finally {
            inFlight = undefined
            settle()
          }
        }
        void run()
        return operation
      }

      /** TTL/error-aware load, called when the panel becomes visible. */
      function ensure() {
        if (disposed) return Promise.resolve()
        if (inFlight !== undefined) return inFlight
        const at = now()
        // Any settled attempt (success, empty result, or failure) doubles as the
        // throttle clock: a stale refresh that failed must not be retried on every
        // re-render or menu re-open, only after one TTL (or via the retry button).
        const attemptedRecently = state.attemptedAt !== undefined && at - state.attemptedAt < ttlMs
        if (state.status === 'ready') {
          if (state.groups.length === 0) {
            if (attemptedRecently) {
              scheduleEmptyRetry()
              return Promise.resolve()
            }
            return startFetch(true)
          }
          if (attemptedRecently) return Promise.resolve()
          return startFetch(true)
        }
        if (state.status === 'error') {
          if (attemptedRecently) return Promise.resolve()
          return startFetch(true)
        }
        return startFetch(true)
      }

      /** Explicit retry: bypass TTL/error suppression and reset the empty budget. */
      function retry() {
        if (disposed) return Promise.resolve()
        if (inFlight !== undefined) return inFlight
        return startFetch(true)
      }

      /**
       * Mark the panel visible; ensures a load and returns a deactivator that
       * cancels the pending empty-catalog timer once the last panel unmounts.
       */
      function activate() {
        activeCount += 1
        everActivated = true
        void ensure()
        let released = false
        return () => {
          if (released) return
          released = true
          activeCount = Math.max(0, activeCount - 1)
          if (activeCount === 0) cancelRetry()
        }
      }

      function subscribe(listener) {
        if (typeof listener !== 'function' || disposed) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      function getSnapshot() {
        return state
      }

      function dispose() {
        disposed = true
        cancelRetry()
        listeners.clear()
      }

      return { getSnapshot, subscribe, ensure, retry, activate, dispose }
    }

    const catalogStores = new WeakMap()
    let catalogStoreFallback = null

    /** Shared catalog store for one remote face (module-level cache). */
    function catalogStoreFor(remote) {
      if (remote !== null && remote !== undefined && (typeof remote === 'object' || typeof remote === 'function')) {
        let store = catalogStores.get(remote)
        if (store === undefined) {
          store = createCatalogStore({ remote })
          catalogStores.set(remote, store)
        }
        return store
      }
      if (catalogStoreFallback === null) catalogStoreFallback = createCatalogStore({})
      return catalogStoreFallback
    }

    // ---------------------------------------------------------------------------
    // Balance cache (module-level, TTL + in-flight de-duplication)
    // ---------------------------------------------------------------------------

    /**
     * Lazy `remote.account.getBalance` reader. The account remote is optional — it
     * is not in this plugin's inject list — so a missing account plugin only means
     * no account balance, never a broken panel.
     *
     * `remote` is a traceable Cordis proxy: reading `remote.account` from a plugin
     * that did not inject `remote.account` throws, even though the namespace is
     * mounted. The plugin therefore passes a lazy `accountFace` built from the
     * unchecked `ctx.get('remote.account')` accessor; `remote.account` remains the
     * fallback for plain-object faces and offline tests.
     */
    function accountFaceOf(remote, face) {
      try {
        const provided = typeof face === 'function' ? face() : face
        if (provided !== null && provided !== undefined && typeof provided.getBalance === 'function') return provided
      } catch {
        // A face getter that throws behaves as unavailable.
      }
      try {
        if (remote !== null && remote !== undefined
          && (typeof remote === 'object' || typeof remote === 'function')) {
          const account = remote.account
          if (account !== null && account !== undefined && typeof account.getBalance === 'function') return account
        }
      } catch {
        // A traced remote without the account injection throws here; treat it as unavailable.
      }
      return undefined
    }

    /**
     * Create one provider-balance cache.
     *
     *   · Non-account providers (everything except `model-crew` and
     *     `deepseek-account`) are read from the relative
     *     `api/dsh-account-balance-rows/balances?providers=…` relay, one request at
     *     a time; providers already fetched within the TTL are not requested again.
     *   · `deepseek-account` alone uses `remote.account.getBalance({ version, locale,
     *     timezoneOffsetSeconds })`; `deepseek-official` is a normal relay provider
     *     and never borrows the account balance.
     *   · Failures keep previously cached values and suppress retries for one TTL,
     *     so search/re-renders never hammer the relay.
     *
     * State: { balances: { [providerId]: entry }, account: string }.
     * `ensure(groups, { locale })` resolves once the triggered reads settle.
     *
     * @param {object} [options] - `{ remote, accountFace, fetch, now, ttlMs }`
     *   (injection points for offline tests).
     * @returns {object} balance store facade.
     */
    function createBalanceStore(options) {
      const config = options !== null && options !== undefined && typeof options === 'object' ? options : {}
      const remote = config.remote
      const now = typeof config.now === 'function' ? config.now : () => Date.now()
      const ttlMs = typeof config.ttlMs === 'number' ? config.ttlMs : BALANCE_TTL_MS
      const fetchFn = typeof config.fetch === 'function'
        ? config.fetch
        : (typeof fetch === 'function' ? fetch : undefined)

      let state = { balances: {}, account: '' }
      let relayAt = {}
      let accountAt
      let relayInFlight
      let accountInFlight
      let relayQueued = new Set()
      let idleWaiters = []
      let disposed = false
      const listeners = new Set()

      function notify() {
        if (disposed) return
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch {
            // Ignore broken subscribers.
          }
        }
      }

      function resolveIdle() {
        if (relayInFlight !== undefined || accountInFlight !== undefined || relayQueued.size > 0) return
        const waiters = idleWaiters
        idleWaiters = []
        for (const resolve of waiters) {
          try {
            resolve()
          } catch {
            // Ignore a broken waiter.
          }
        }
      }

      function whenIdle() {
        if (relayInFlight === undefined && accountInFlight === undefined && relayQueued.size === 0) {
          return Promise.resolve()
        }
        return new Promise(resolve => { idleWaiters.push(resolve) })
      }

      function requestRelay(ids, at) {
        if (disposed || ids.length === 0) return
        if (relayInFlight !== undefined) {
          for (const id of ids) {
            const seen = relayAt[id]
            if (seen === undefined || at - seen >= ttlMs) relayQueued.add(id)
          }
          return
        }
        const needs = ids.filter(id => {
          const seen = relayAt[id]
          return seen === undefined || at - seen >= ttlMs
        })
        if (needs.length === 0) return
        relayInFlight = runRelay(needs)
      }

      async function runRelay(ids) {
        await Promise.resolve()
        const query = `api/dsh-account-balance-rows/balances?providers=${encodeURIComponent(ids.join(','))}`
        let body = null
        try {
          if (fetchFn !== undefined) {
            const response = await fetchFn(query, { headers: { accept: 'application/json' } })
            if (response !== null && response !== undefined && response.ok === true && typeof response.json === 'function') {
              body = await response.json()
            }
          }
        } catch {
          body = null
        }
        try {
          const settleAt = now()
          const received = body !== null && body !== undefined && typeof body === 'object'
            && body.balances !== null && body.balances !== undefined && typeof body.balances === 'object'
            ? body.balances
            : null
          let changed = false
          const merged = { ...state.balances }
          for (const id of ids) {
            relayAt[id] = settleAt
            if (received !== null && Object.prototype.hasOwnProperty.call(received, id)) {
              const entry = received[id]
              if (merged[id] !== entry) {
                merged[id] = entry
                changed = true
              }
            }
          }
          if (changed) {
            state = { ...state, balances: merged }
            notify()
          }
        } finally {
          relayInFlight = undefined
          const pending = [...relayQueued]
          relayQueued = new Set()
          if (pending.length > 0 && !disposed) requestRelay(pending, now())
          resolveIdle()
        }
      }

      function requestAccount(locale, at, accountFace) {
        if (disposed) return
        const account = accountFaceOf(remote, accountFace)
        if (account === undefined) return
        if (accountAt !== undefined && at - accountAt < ttlMs) return
        if (accountInFlight !== undefined) return
        accountInFlight = runAccount(account, locale)
      }

      async function runAccount(account, locale) {
        await Promise.resolve()
        try {
          const result = await account.getBalance({
            version: '1',
            locale,
            timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
          })
          const text = accountBalanceText(result)
          accountAt = now()
          if (text !== null && text !== state.account) {
            state = { ...state, account: text }
            notify()
          }
        } catch {
          accountAt = now()
        } finally {
          accountInFlight = undefined
          resolveIdle()
        }
      }

      /**
       * Request any missing/stale balances for the current catalog groups.
       * @param {Array<object>} groups - catalog provider groups.
       * @param {{locale?: string, accountFace?: () => object | undefined}} [opts] -
       *   active language and lazy account face for the account call.
       * @returns {Promise<void>} settles when the triggered reads finish.
       */
      function ensure(groups, opts) {
        if (disposed) return Promise.resolve()
        const list = Array.isArray(groups) ? groups : []
        const at = now()
        const locale = opts !== null && opts !== undefined && typeof opts.locale === 'string' && opts.locale !== ''
          ? opts.locale
          : 'zh-CN'
        const ids = []
        let wantsAccount = false
        for (const group of list) {
          if (group === null || group === undefined || typeof group !== 'object') continue
          const id = typeof group.id === 'string' ? group.id : ''
          if (id === '' || id === MIXED_PROVIDER) continue
          if (id === DEEPSEEK_ACCOUNT) {
            wantsAccount = true
            continue
          }
          if (!ids.includes(id)) ids.push(id)
        }
        requestRelay(ids, at)
        if (wantsAccount) requestAccount(locale, at, opts === null || opts === undefined ? undefined : opts.accountFace)
        return whenIdle()
      }

      function subscribe(listener) {
        if (typeof listener !== 'function' || disposed) return () => {}
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }

      function getSnapshot() {
        return state
      }

      function dispose() {
        disposed = true
        listeners.clear()
      }

      return { getSnapshot, subscribe, ensure, whenIdle, dispose }
    }

    const balanceStores = new WeakMap()
    let balanceStoreFallback = null

    /** Shared balance store for one remote face (module-level cache). */
    function balanceStoreFor(remote) {
      if (remote !== null && remote !== undefined && (typeof remote === 'object' || typeof remote === 'function')) {
        let store = balanceStores.get(remote)
        if (store === undefined) {
          store = createBalanceStore({ remote })
          balanceStores.set(remote, store)
        }
        return store
      }
      if (balanceStoreFallback === null) balanceStoreFallback = createBalanceStore({})
      return balanceStoreFallback
    }

    // ---------------------------------------------------------------------------
    // React helpers and inline effort host
    // ---------------------------------------------------------------------------

    /** Live snapshot of one config form. */
    function useFormSnapshot(form) {
      return React.useSyncExternalStore(
        React.useCallback(listener => form.subscribe(listener), [form]),
        React.useCallback(() => form.getSnapshot(), [form]),
      )
    }

    /** The codex slider API, only once its `mount` function exists. */
    function readSliderApi() {
      try {
        if (typeof window === 'undefined' || window === null) return undefined
        const api = window.__dshCodexEffortSlider
        if (api !== null && api !== undefined && typeof api.mount === 'function') return api
      } catch {
        // Ignore an inaccessible global.
      }
      return undefined
    }

    /**
     * Fallback effort control: a plain native `<select>` over the model's own stops.
     * Used only while the codex slider plugin has not published its API. ArrowUp /
     * ArrowDown are kept for the native select (the host's root menu would otherwise
     * move focus); Escape and Tab pass through to the menu.
     */
    function EffortSelect(props) {
      const { stops, activeId, disabled, label, onChange } = props
      return h('select', {
        className: 'mcSelect',
        value: activeId,
        disabled: disabled === true,
        'aria-label': label,
        onChange: event => {
          if (typeof onChange === 'function') onChange(event.target.value)
        },
        onKeyDown: event => {
          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
            // Keep the native select's own arrow handling; do not let the host menu
            // move focus. Escape and Tab stay untouched for the menu.
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
          }
        },
      }, stops.map((stop, at) => h('option', {
        key: stop.id === '' ? `__mc_stop_${at}` : stop.id,
        value: stop.id,
      }, stop.name)))
    }

    /**
     * Mount the real `dsh-codex-effort-slider` control for one model row, or the
     * native select fallback while its API is absent.
     *
     * The slider is mounted once per (API, stop list, disabled, label) and updated
     * in place through `handle.update(inlineMixState(...))`, so effort changes and
     * catalog refreshes never tear down a drag. The mount effect deliberately does
     * not depend on the current stop index or callback identity; `label` is in the
     * deps only so a locale/model-name change refreshes the control's accessible
     * name. If `mount` hands back no usable handle (no `.update`, e.g. the plugin's
     * noop when ReactDOM could not create a root), the row falls back to the native
     * select instead of leaving an empty host.
     */
    function InlineEffortHost(props) {
      const { stops, activeId, disabled, label, onChange } = props
      const groupName = typeof props.groupName === 'string' ? props.groupName : ''
      const modelNameText = typeof props.modelName === 'string' ? props.modelName : ''
      const hostRef = React.useRef(null)
      const handleRef = React.useRef(null)
      const onChangeRef = React.useRef(onChange)
      onChangeRef.current = onChange
      const stateRef = React.useRef({ stops, activeId, groupName, modelName: modelNameText })
      stateRef.current = { stops, activeId, groupName, modelName: modelNameText }
      const [api, setApi] = React.useState(readSliderApi())
      const [mountFailed, setMountFailed] = React.useState(false)
      const apiNow = api !== null && api !== undefined && typeof api.mount === 'function' ? api : undefined
      // Include each stop's displayed name so a catalog/locale refresh updates the
      // state object, while the same stop list keeps the slider mounted.
      const stopsKey = JSON.stringify((Array.isArray(stops) ? stops : []).map(stop => [stop.id, stop.name]))

      // The codex plugin may still be loading on first paint; poll briefly.
      React.useEffect(() => {
        if (apiNow !== undefined) return undefined
        let attempts = 0
        const timer = setInterval(() => {
          attempts += 1
          const next = readSliderApi()
          if (next !== undefined) {
            setApi(next)
            return
          }
          if (attempts >= SLIDER_API_POLL_ATTEMPTS) clearInterval(timer)
        }, SLIDER_API_POLL_MS)
        return () => clearInterval(timer)
      }, [apiNow])

      // Mount once per (API, stop list, permanent lock, label). The state and
      // callback are read through refs so index changes never re-run this effect;
      // `label` changes only on a locale/model rename, never during a drag.
      React.useEffect(() => {
        const el = hostRef.current
        if (el === null || apiNow === undefined || mountFailed) return undefined
        const current = stateRef.current
        let handle
        try {
          handle = apiNow.mount(el, {
            state: inlineMixState(current.stops, current.activeId, {
              groupName: current.groupName,
              modelName: current.modelName,
            }),
            disabled: disabled === true,
            label,
            onChange: next => {
              if (typeof onChangeRef.current === 'function') onChangeRef.current(next)
            },
          })
        } catch {
          handle = undefined
        }
        // The codex mount returns a disposer function carrying `.update`; anything
        // without `.update` (for example its no-op fallback when no React root could
        // be created) cannot drive the row, so fall back to the native select.
        if (handle === null || handle === undefined || typeof handle.update !== 'function') {
          try {
            if (typeof handle === 'function') handle()
            else if (handle !== null && handle !== undefined && typeof handle.dispose === 'function') handle.dispose()
          } catch {
            // Ignore a broken cleanup.
          }
          setMountFailed(true)
          return undefined
        }
        handleRef.current = handle
        return () => {
          if (handleRef.current === handle) handleRef.current = null
          try {
            if (typeof handle === 'function') handle()
            else if (typeof handle.dispose === 'function') handle.dispose()
          } catch {
            // Disposal must never break unmounting.
          }
        }
      }, [apiNow, stopsKey, disabled, label, mountFailed])

      // Push effort/index changes (and label refreshes) into the mounted slider.
      React.useEffect(() => {
        const handle = handleRef.current
        if (handle === null || handle === undefined || typeof handle.update !== 'function') return
        try {
          handle.update(inlineMixState(stops, activeId, { groupName, modelName: modelNameText }))
        } catch {
          // A failed update must not break the row.
        }
      }, [stopsKey, activeId, groupName, modelNameText, apiNow])

      if (apiNow === undefined || mountFailed) {
        return h(EffortSelect, { stops, activeId, disabled, label, onChange })
      }
      return h('div', { className: 'mcSliderHost', ref: hostRef })
    }

    // ---------------------------------------------------------------------------
    // Inline section component
    // ---------------------------------------------------------------------------

    /** Display name of the chief, resolved against the loaded catalog when possible. */
    function chiefNameOf(groups, chief) {
      if (chief === undefined || chief === null) return ''
      const id = modelIdOfMixEntry(chief)
      let fallback = ''
      for (const group of Array.isArray(groups) ? groups : []) {
        if (group === null || group === undefined || typeof group !== 'object') continue
        for (const model of modelsOf(group)) {
          if (model.id !== id) continue
          if (group.id === chief.provider) return modelName(model)
          if (fallback === '') fallback = modelName(model)
        }
      }
      return fallback !== '' ? fallback : id
    }

    /**
     * Inline section appended to the composer model menu's root pane. Lists the
     * catalog grouped by provider with a per-model switch row, the chief badge and
     * caption, a search box for large catalogs, provider balances and the per-model
     * effort controls. Never closes the menu; only the host owns open/close.
     */
    function CrewModelsOptions(props) {
      const { t, form, remote, locale, locked, accountFace } = props
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const validSession = sessionId.trim() !== ''
      const snapshot = useFormSnapshot(form)

      // All hooks are unconditional, before any early return.
      const addressedChild = typeof props.useSession === 'function'
        ? props.useSession(session => session !== null && session !== undefined
          && session.subagent !== null && session.subagent !== undefined)
        : false
      const listedChild = typeof props.useSessions === 'function'
        ? props.useSessions(state => {
          const entry = state !== null && state !== undefined && state.byId !== undefined
            ? state.byId[sessionId]
            : undefined
          return entry !== null && entry !== undefined && entry.origin === 'subagent'
        })
        : false
      const selection = typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      const isChild = addressedChild === true || listedChild === true
      const visible = validSession && !isChild && mixedRouteSelected(selection)

      const [query, setQuery] = React.useState('')
      const [clearArmed, setClearArmed] = React.useState(false)
      const [pickArmed, setPickArmed] = React.useState(false)
      const searchRef = React.useRef(null)
      const crewRef = React.useRef(null)
      const writerRef = React.useRef(null)
      if (writerRef.current === null) writerRef.current = createMixWriter({ form })
      const writer = writerRef.current
      const writerState = React.useSyncExternalStore(writer.subscribe, writer.getSnapshot)

      const catalogStore = catalogStoreFor(remote)
      const catalog = React.useSyncExternalStore(catalogStore.subscribe, catalogStore.getSnapshot)
      const balanceStore = balanceStoreFor(remote)
      const balanceState = React.useSyncExternalStore(balanceStore.subscribe, balanceStore.getSnapshot)
      const hiddenSet = useHiddenModels()

      const catalogGroups = catalog.groups
      // Follow the model picker: models hidden by the visibility plugins are
      // not offered in the roster either.
      const groups = React.useMemo(() => filterHiddenGroups(catalogGroups, hiddenSet), [catalogGroups, hiddenSet])
      let totalModels = 0
      for (const group of groups) totalModels += modelsOf(group).length
      const showSearch = totalModels > SEARCH_THRESHOLD

      // Keep the search field empty while it is hidden, so a stale query cannot
      // filter a smaller catalog later.
      React.useEffect(() => {
        if (!showSearch) setQuery('')
      }, [showSearch])

      // Only fetch while the panel is actually on screen; deactivation cancels the
      // delayed empty-catalog re-read when the menu closes.
      React.useEffect(() => {
        if (!visible) return undefined
        return catalogStore.activate()
      }, [visible, catalogStore, sessionId])

      // Provider balances follow the catalog groups; the TTL/dedupe in the store
      // keeps search re-renders and menu re-opens from re-requesting.
      React.useEffect(() => {
        if (!visible || catalogGroups.length === 0) return
        void balanceStore.ensure(catalogGroups, { locale: accountLocaleOf(locale), accountFace })
      }, [visible, balanceStore, catalogGroups, locale, accountFace])

      // Adopt host snapshot changes (catch-up, external edits). The writer's
      // attach/detach pair is StrictMode-safe: React's effect replay detaches then
      // re-attaches the same writer, while a real unmount leaves it detached (no
      // listener notifications / no setState) and lets already-queued writes drain.
      React.useEffect(() => {
        writer.sync()
      }, [writer, snapshot])
      React.useEffect(() => {
        writer.attach()
        return () => { void writer.detach() }
      }, [writer])

      if (!validSession) return null
      if (isChild) return null
      if (!mixedRouteSelected(selection)) {
        return h('div', { className: 'mcCrew mcHintOnly' },
          h('style', null, CSS),
          h('p', { className: 'mcNote mcEntryHint', role: 'note' }, t('entryHint')))
      }

      const lock = Boolean(locked) || snapshot.status !== 'ready' || snapshot.writable !== true
      const saving = writerState.saving === true
      const error = writerState.error
      const hostSessions = entriesOf(snapshot)
      const sessions = writerState.desired !== null ? writerState.desired : hostSessions
      const mix = mixOfEntries(sessions, sessionId)
      const chief = chiefOf(mix)
      // While dsh-model-family-picker is active the panel follows the exact
      // family grouping/order/display names of the model list the user just
      // used; with the shipped selector (no API) it stays provider-grouped.
      const familyView = familyViewOf(groups)
      const chiefName = familyView !== null && chief !== undefined
        ? (() => {
          for (const entry of familyView) {
            const found = entry.choices.find(choice => choice.group.id === chief.provider && choice.model.id === chief.model)
            if (found !== undefined) return found.display
          }
          return chiefNameOf(catalogGroups, chief)
        })()
        : chiefNameOf(catalogGroups, chief)
      const activeQuery = showSearch ? query : ''
      const filteredGroups = filterGroups(groups, activeQuery)
      const filteredFamilies = familyView !== null ? filterFamilies(familyView, activeQuery) : null
      const hasVisibleRows = filteredFamilies !== null ? filteredFamilies.length > 0 : filteredGroups.length > 0
      const groupsEmpty = groups.length === 0
      const loading = catalog.status === 'loading' || catalog.status === 'idle'
      const catalogFailed = catalog.status === 'error'
      const staleHint = catalog.status === 'ready' && catalog.error !== null && groups.length > 0
      const noMatch = showSearch && activeQuery.trim() !== '' && !hasVisibleRows
      const readOnly = snapshot.status === 'ready' && snapshot.writable !== true
      const unavailable = snapshot.status === 'unavailable'
      const configLoading = snapshot.status === 'loading'
      const catalogFailures = Array.isArray(catalog.failures) ? catalog.failures : []
      const failureNames = []
      for (const failure of catalogFailures) {
        if (failure === null || failure === undefined || typeof failure !== 'object') continue
        const label = typeof failure.name === 'string' && failure.name !== ''
          ? failure.name
          : (typeof failure.id === 'string' ? failure.id : '')
        if (label !== '' && !failureNames.includes(label)) failureNames.push(label)
      }
      const partialCatalog = failureNames.length > 0
      // Ticked models with no selectable row in the loaded catalog (removed from the
      // provider, or hidden as non-chat entries). Only computed once the catalog has
      // actually loaded; during the first load or a hard error we cannot tell what is
      // missing, so a failed/loading catalog never labels the mix as orphaned.
      const orphans = catalog.status === 'ready' ? orphanModels(mix, groups) : []

      const pickForMeDisabled = lock || loading || catalogFailed || groupsEmpty

      /** One tap: use the two most suitable models currently in the catalog. */
      const pickForMe = () => {
        if (lock) return
        const picks = recommendedModels(groups)
        if (picks.length === 0) return
        if (mix.length > 0 && !pickArmed) {
          setClearArmed(false)
          setPickArmed(true)
          return
        }
        setPickArmed(false)
        setClearArmed(false)
        writer.dispatch(entries => withSessionModels(entries, sessionId, picks))
      }

      /** Two taps: the first asks for confirmation, the second clears the mix. */
      const clearAll = () => {
        if (lock) return
        if (!clearArmed) {
          setPickArmed(false)
          setClearArmed(true)
          return
        }
        setClearArmed(false)
        writer.dispatch(entries => withSessionModels(entries, sessionId, []))
      }

      const pickForMeReason = !pickForMeDisabled
        ? ''
        : groupsEmpty
          ? t('pickForMeEmpty')
          : catalogFailed
            ? t('catalogError')
            : loading || configLoading
              ? t('mixLoading')
              : unavailable
                ? t('mixUnavailable')
                : readOnly
                  ? t('mixReadOnly')
                  : ''

      const onSearchKeyDown = event => {
        if (event === null || event === undefined) return
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        // Keep the search box's own arrows from reaching the host menu's row focus
        // walk; do not preventDefault, so native caret/IME behavior is unchanged.
        // Escape and Tab are not touched and still reach the host menu.
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      }

      const onCrewKeyDown = event => {
        if (!showSearch || event === null || event === undefined) return
        const native = event.nativeEvent
        if (event.isComposing === true
          || (native !== null && native !== undefined && native.isComposing === true)) return
        if (event.key !== '/' || event.ctrlKey === true || event.metaKey === true || event.altKey === true) return
        const target = event.target
        // Typing "/" inside the search box (or any other text entry / editable region)
        // must keep its normal meaning; the shortcut only fires from the panel itself.
        if (searchRef.current !== null && target === searchRef.current) return
        if (target !== null && target !== undefined && typeof target === 'object') {
          const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
          if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable === true) return
          try {
            if (typeof target.closest === 'function' && target.closest('[contenteditable]') !== null) return
          } catch {
            // Malformed event targets (offline mocks) are treated as non-editable.
          }
        }
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        const input = searchRef.current
        if (input !== null && input !== undefined && typeof input.focus === 'function') input.focus()
      }

      const dispatchSetEffort = (group, model, effort) => {
        if (lock) return
        const route = routeKey(group.id, model.id)
        writer.dispatch(entries => {
          // A slider commit can land after the row was unticked (or after another
          // window removed it); never re-add a model that is no longer in the mix.
          const present = mixOfEntries(entries, sessionId)
            .some(item => routeKey(item.provider, item.model) === route)
          if (!present) return entries
          return withModel(entries, sessionId, {
            provider: group.id,
            model: model.id,
            effort,
          }, true)
        })
      }

      const toggle = (group, model, variantKey) => {
        if (lock) return
        setClearArmed(false)
        setPickArmed(false)
        // Capture the intent (include vs exclude) from the writer's live optimistic
        // state, so the action is absolute. Rapid double-clicks still alternate
        // (the first dispatch updates the live state synchronously), and replaying
        // a queued toggle after a conflict re-applies the user's intent instead of
        // flipping whatever the latest host state happens to hold.
        const live = writer.getState().desired !== null
          ? writer.getState().desired
          : entriesOf(form.getSnapshot())
        const liveMix = mixOfEntries(live, sessionId)
        if (typeof variantKey === 'string' && variantKey !== '') {
          // A routed row represents the whole model variant: unticking removes
          // every provider entry of that variant, ticking adds the row's route.
          const matches = liveMix.filter(item => variantKeyOfRoute(groups, item.provider, item.model) === variantKey)
          if (matches.length > 0) {
            writer.dispatch(entries => {
              let next = entries
              for (const item of matches) {
                next = withModel(next, sessionId, { provider: item.provider, model: item.model, effort: '' }, false)
              }
              return next
            })
          } else {
            writer.dispatch(entries => withModel(entries, sessionId, {
              provider: group.id,
              model: model.id,
              effort: '',
            }, true))
          }
          return
        }
        const route = routeKey(group.id, model.id)
        const on = liveMix.some(item => routeKey(item.provider, item.model) === route)
        writer.dispatch(entries => withModel(entries, sessionId, {
          provider: group.id,
          model: model.id,
          effort: '',
        }, !on))
      }

      /** Latest ticked state of one route, read from the writer's live state. */
      const latestPickOf = route => {
        const latestSessions = writer.getState().desired !== null
          ? writer.getState().desired
          : entriesOf(form.getSnapshot())
        return mixOfEntries(latestSessions, sessionId).find(item => routeKey(item.provider, item.model) === route)
      }

      /**
       * An orphan row is about to unmount. If it currently owns focus, park focus on
       * a stable control inside the panel first (search box, another switch row, or
       * the panel container) so losing the focused node cannot drop focus to <body>
       * and let the host close the menu.
       */
      const parkOrphanFocus = target => {
        try {
          if (typeof document === 'undefined' || document.activeElement === null || document.activeElement === undefined) return
          const active = document.activeElement
          const ownsFocus = active === target
            || (target !== null && target !== undefined && typeof target.contains === 'function' && target.contains(active))
          if (!ownsFocus) return
          const search = searchRef.current
          if (search !== null && search !== undefined && typeof search.focus === 'function') {
            search.focus()
            return
          }
          const root = crewRef.current
          if (root !== null && root !== undefined && typeof root.querySelectorAll === 'function') {
            const rows = [...root.querySelectorAll('button[role="switch"]:not([disabled])')]
              .filter(node => node !== target)
            if (rows.length > 0 && typeof rows[0].focus === 'function') {
              rows[0].focus()
              return
            }
          }
          if (root !== null && root !== undefined && typeof root.focus === 'function') root.focus()
        } catch {
          // Focus parking is best-effort; removal still proceeds.
        }
      }

      const removeOrphan = (event, orphan) => {
        if (lock) return
        setClearArmed(false)
        setPickArmed(false)
        const target = event !== null && event !== undefined ? event.currentTarget : undefined
        parkOrphanFocus(target)
        // Absolute removal: rapid double-clicks stay a removal and a conflict replay
        // cannot turn it into a re-add.
        writer.dispatch(entries => withModel(entries, sessionId, {
          provider: orphan.provider,
          model: orphan.model,
          effort: '',
        }, false))
      }

      const renderOrphan = orphan => {
        const route = routeKey(orphan.provider, orphan.model)
        const idText = orphan.model
        const isChief = chief !== undefined && routeKey(chief.provider, chief.model) === route
        return h('div', { key: `orphan:${route}`, className: 'mcItem mcOrphanItem' },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': true,
            'aria-label': t('rowRemoveAriaPlain', { model: idText }),
            'data-orphan': '1',
            'data-model-id': orphan.model,
            'data-provider-id': orphan.provider,
            className: 'mcRow mcRowOn mcRowOrphan',
            disabled: lock,
            title: t('rowTitleRemove', { id: idText }),
            onClick: event => { removeOrphan(event, orphan) },
          },
            h('span', { className: 'mcCheck mcCheckOn', 'aria-hidden': 'true' }, '\u2713'),
            h('span', { className: 'mcName' }, idText),
            isChief ? h('span', { className: 'mcChief' }, t('chiefBadge')) : null))
      }

      /** The actual route a family-view row stands for (a ticked provider for a routed variant). */
      const choiceRouteOf = choice => {
        if (choice === null || choice === undefined || typeof choice !== 'object') return null
        const variantKey = typeof choice.variantKey === 'string' ? choice.variantKey : ''
        if (choice.routed === true && variantKey !== '') {
          const matched = mix.find(item => variantKeyOfRoute(groups, item.provider, item.model) === variantKey)
          if (matched !== undefined) {
            const group = groups.find(candidate => candidate !== null && candidate !== undefined && candidate.id === matched.provider)
            const model = group === undefined ? undefined : modelsOf(group).find(candidate => candidate !== null && candidate !== undefined && candidate.id === matched.model)
            if (group !== undefined && model !== undefined) return { group, model, variantKey }
          }
          return { group: choice.group, model: choice.model, variantKey }
        }
        return { group: choice.group, model: choice.model, variantKey: '' }
      }

      const renderModel = (group, model, displayName, rowBalance, variantKey) => {
        const route = routeKey(group.id, model.id)
        const tagged = typeof variantKey === 'string' && variantKey !== ''
          ? mix.filter(item => variantKeyOfRoute(groups, item.provider, item.model) === variantKey)
          : undefined
        const picked = tagged !== undefined
          ? (tagged.find(item => routeKey(item.provider, item.model) === route) ?? tagged[0])
          : mix.find(item => routeKey(item.provider, item.model) === route)
        const name = typeof displayName === 'string' && displayName !== '' ? displayName : modelName(model)
        const stops = effortStops(group, model.id)
        const fallbackEffort = defaultEffortOf(group, model.id)
        const stopIndex = currentStopIndex(stops, picked === undefined ? '' : picked.effort, fallbackEffort)
        const activeId = stops[stopIndex] === undefined ? '' : stops[stopIndex].id
        const levelName = stops[stopIndex] === undefined ? '' : stops[stopIndex].name
        const isChief = chief !== undefined && (tagged !== undefined
          ? variantKeyOfRoute(groups, chief.provider, chief.model) === variantKey
          : routeKey(chief.provider, chief.model) === route)
        const multiStop = stops.length > 1
        const idText = typeof model.id === 'string' && model.id !== '' ? model.id : name
        // Readable, actionable row copy: a ticked row names its current effort, and
        // the tooltip points at the row-level ←/→ shortcut (the slider itself sits
        // below the host's Tab row rule, so the row keys are the keyboard path).
        const ariaLabel = picked !== undefined
          ? (multiStop && levelName !== ''
            ? t('rowRemoveAria', { model: name, effort: levelName })
            : t('rowRemoveAriaPlain', { model: name }))
          : t('rowAddAria', { model: name })
        const rowTitle = picked !== undefined
          ? (multiStop ? t('rowTitleRemoveEffort', { id: idText }) : t('rowTitleRemove', { id: idText }))
          : t('rowTitleAdd', { id: idText })
        const onRowKeyDown = event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          if (picked === undefined || stops.length <= 1 || lock) return
          // Step one advertised stop, clamped at the ends; the key belongs to the row.
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          const delta = event.key === 'ArrowRight' ? 1 : -1
          const latest = latestPickOf(route)
          if (latest === undefined) return
          const at = currentStopIndex(stops, latest.effort, fallbackEffort)
          const next = Math.max(0, Math.min(stops.length - 1, at + delta))
          if (next !== at) dispatchSetEffort(group, model, stops[next].id)
        }
        return h('div', { key: route, className: 'mcItem' },
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': picked !== undefined,
            'aria-label': ariaLabel,
            'aria-keyshortcuts': picked !== undefined && multiStop ? 'ArrowLeft ArrowRight' : undefined,
            'data-model-id': model.id,
            'data-provider-id': group.id,
            className: `mcRow${picked !== undefined ? ' mcRowOn' : ''}`,
            disabled: lock,
            title: rowTitle,
            onClick: event => {
              // If a focusable control inside this model's block (the fallback select
              // or the real slider track) currently owns focus, park focus on this
              // stable row first: unticking removes that control, and losing focus to
              // <body> could let the host close the menu. A row that already owns
              // focus, or a mouse press on the row itself, is left untouched.
              const target = event !== null && event !== undefined ? event.currentTarget : undefined
              try {
                if (target !== null && target !== undefined && typeof target.focus === 'function'
                  && typeof document !== 'undefined' && document.activeElement !== null
                  && document.activeElement !== target) {
                  const item = typeof target.closest === 'function' ? target.closest('.mcItem') : null
                  if (item !== null && item !== undefined && typeof item.contains === 'function'
                    && item.contains(document.activeElement)) {
                    target.focus()
                  }
                }
              } catch {
                // Focus parking is best-effort; toggling still happens.
              }
              toggle(group, model, variantKey)
            },
            onKeyDown: onRowKeyDown,
          },
            h('span', {
              className: `mcCheck${picked !== undefined ? ' mcCheckOn' : ''}`,
              'aria-hidden': 'true',
            }, picked !== undefined ? '\u2713' : ''),
            h('span', { className: 'mcName' }, name),
            h('span', {
              className: `mcState${picked !== undefined ? ' mcStateOn' : ''}`,
              'aria-hidden': 'true',
            }, picked !== undefined ? t('rowStateOn') : t('rowStateAdd')),
            typeof rowBalance === 'string' && rowBalance !== ''
              ? h('span', { className: 'mcRowBalance' }, rowBalance)
              : null,
            isChief ? h('span', { className: 'mcChief' }, t('chiefBadge')) : null),
          // The effort slider only appears for a ticked model that advertises more
          // than one reasoning stop; it sits below the row as a sibling, never inside
          // the switch button, so the two controls keep their own keyboard semantics.
          picked !== undefined && stops.length > 1
            ? h('div', { className: 'mcEffortRow' },
              h('div', { className: 'mcEffortHead' },
                h('span', { className: 'mcEffortLabel' }, t('effortLabel')),
                h('span', { className: 'mcEffortValue' }, levelName)),
              h(InlineEffortHost, {
                stops,
                activeId,
                disabled: lock,
                label: t('effortAria', { model: name }),
                groupName: t('mixLabel'),
                modelName: t('mixRouteName'),
                onChange: effort => { dispatchSetEffort(group, model, effort) },
              }))
            : null)
      }

      // Retry is a real menu item row so the host's ArrowUp/ArrowDown focus walk and
      // its Tab-activates-the-focused-row rule can reach and trigger it.
      const renderRetry = () => h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'mcBtn',
        onClick: () => { void catalogStore.retry() },
      }, t('catalogRetry'))

      return h('div', {
        ref: crewRef,
        className: 'mcCrew',
        // Focusable only programmatically: lets orphan removal and other in-panel
        // focus parking keep focus inside the menu (tabIndex -1 stays out of Tab order).
        tabIndex: -1,
        onKeyDown: onCrewKeyDown,
      },
        h('style', null, CSS),
        h('div', { className: 'mcHead' },
          h('span', { className: 'mcHeadTitle' },
            h('span', { className: 'mcHeadDot', 'aria-hidden': 'true' }),
            t('mixLabel')),
          h('span', { className: 'mcHeadRight' },
            saving ? h('span', { className: 'mcSaving', role: 'status' }, t('mixSaving')) : null)),
        h('div', { className: 'mcEasy' },
          chief === undefined
            ? h('p', { className: 'mcChiefLine mcChiefNone', role: 'status', 'aria-live': 'polite' }, t('chiefNone'))
            : h('div', { className: 'mcNow', role: 'status', 'aria-live': 'polite' },
              h('p', { className: 'mcChiefLine' }, t('chiefLine', { model: chiefName })),
              mix.length > 1
                ? h('p', { className: 'mcHelpersLine' }, t('helpersLine', { count: String(mix.length - 1) }))
                : null),
          h('p', { className: 'mcEasyHelp' }, t('crewWhat')),
          h('p', { className: 'mcEasyHelp' }, t('crewHelp')),
          h('div', { className: 'mcQuick' },
            h('button', {
              type: 'button',
              role: 'menuitem',
              className: 'mcQuickPrimary',
              disabled: pickForMeDisabled,
              'aria-label': pickArmed && mix.length > 0 ? t('pickForMeConfirmAria') : t('pickForMeAria'),
              'aria-describedby': pickForMeReason === '' ? undefined : 'mcQuickReason',
              title: groupsEmpty || loading || catalogFailed
                ? t('pickForMeEmpty')
                : (pickArmed && mix.length > 0 ? t('pickForMeConfirmAria') : t('pickForMeAria')),
              onClick: pickForMe,
            }, pickArmed && mix.length > 0 ? t('pickForMeConfirm') : t('pickForMe')),
            pickForMeReason === ''
              ? null
              : h('p', { className: 'mcEasyHelp', id: 'mcQuickReason' }, pickForMeReason),
            mix.length > 0
              ? h('button', {
                type: 'button',
                role: 'menuitem',
                className: `mcQuickGhost${clearArmed ? ' mcQuickDanger' : ''}`,
                disabled: lock,
                'aria-label': clearArmed ? t('clearAllConfirm') : t('clearAllAria'),
                onClick: clearAll,
              }, clearArmed ? t('clearAllConfirm') : t('clearAll'))
              : null)),
        showSearch
          ? h('div', { className: 'mcSearchRow' },
            h('input', {
              ref: searchRef,
              className: 'mcSearch',
              type: 'text',
              role: 'searchbox',
              value: query,
              placeholder: t('searchPlaceholder'),
              'aria-label': t('searchPlaceholder'),
              'aria-description': t('searchShortcut'),
              'aria-keyshortcuts': '/',
              title: t('searchShortcut'),
              spellCheck: false,
              autoComplete: 'off',
              onChange: event => { setQuery(event.target.value) },
              onKeyDown: onSearchKeyDown,
            }))
          : null,
        unavailable
          ? h('p', { className: 'mcNote' }, t('mixUnavailable'))
          : (readOnly ? h('p', { className: 'mcNote' }, t('mixReadOnly')) : null),
        loading || configLoading
          ? h('p', { className: 'mcNote' }, t('mixLoading'))
          : null,
        catalogFailed
          ? h('div', { className: 'mcNote mcNoteError', role: 'alert' },
            h('span', null, catalog.error === null || catalog.error === undefined || catalog.error === ''
              ? t('catalogError')
              : `${t('catalogError')} ${catalog.error}`),
            renderRetry())
          : null,
        staleHint
          ? h('div', { className: 'mcNote mcNoteWarn' },
            h('span', null, t('catalogStale')),
            renderRetry())
          : null,
        partialCatalog
          ? h('div', { className: 'mcNote mcNoteWarn' },
            h('span', null, t('catalogPartial', { names: failureNames.join(', ') })),
            renderRetry())
          : null,
        !loading && !catalogFailed && groupsEmpty
          ? h('p', { className: 'mcNote' }, t('mixEmpty'))
          : null,
        filteredFamilies !== null
          ? filteredFamilies.map(entry => h('div', {
            key: `family:${entry.family}`,
            className: 'mcGroupBlock',
            'data-family': entry.family,
          },
            h('div', { className: 'mcGroup' },
              h('span', { className: 'mcGroupName', title: entry.family }, entry.family)),
            entry.choices.map(choice => {
              const resolved = choiceRouteOf(choice)
              if (resolved === null || resolved.group === undefined || resolved.model === undefined) return null
              return renderModel(
                resolved.group,
                resolved.model,
                choice.display,
                groupBalanceText(resolved.group, balanceState),
                resolved.variantKey,
              )
            })))
          : filteredGroups.map(group => {
            const balanceText = groupBalanceText(group, balanceState)
            return h('div', { key: group.id, className: 'mcGroupBlock' },
              h('div', { className: 'mcGroup' },
                h('span', { className: 'mcGroupName', title: prettyGroupName(group) }, prettyGroupName(group)),
                balanceText === '' ? null : h('span', { className: 'mcBalance' }, balanceText)),
              modelsOf(group).map(model => renderModel(group, model)))
          }),
        orphans.length === 0
          ? null
          : h('div', {
            key: 'mc-orphans',
            className: 'mcGroupBlock mcOrphanBlock',
            'data-orphan-group': '1',
          },
            h('div', { className: 'mcGroup' },
              h('span', { className: 'mcGroupName', title: t('orphanGroup') }, t('orphanGroup'))),
            h('p', { className: 'mcNote mcOrphanHint' }, t('orphanHint')),
            orphans.map(renderOrphan)),
        noMatch
          ? h('p', { className: 'mcNote' }, t('searchEmpty'))
          : null,
        error === null || error === undefined
          ? null
          : h('div', {
            className: 'mcNote mcNoteError mcAlert',
            role: 'alert',
            title: error.message === undefined || error.message === '' ? undefined : String(error.message),
          },
            error.kind === 'conflict'
              ? h('span', null, t('mixConflict'))
              : h('span', null, t('mixFailedRetry'))))
    }

    /**
     * Composer quick-start button: one click fills a missing or short roster
     * with the two recommended models and switches this conversation to the
     * mixed route. Shows a plain "on" status once both parts are in place.
     */
    function QuickStartButton(props) {
      const { t, form, remote, sessionId, getModelDirectories } = props
      const validSession = typeof sessionId === 'string' && sessionId.trim() !== ''
      const snapshot = useFormSnapshot(form)
      const addressedChild = typeof props.useSession === 'function'
        ? props.useSession(session => session !== null && session !== undefined
          && session.subagent !== null && session.subagent !== undefined)
        : false
      const listedChild = typeof props.useSessions === 'function'
        ? props.useSessions(state => {
          const entry = state !== null && state !== undefined && state.byId !== undefined
            ? state.byId[sessionId]
            : undefined
          return entry !== null && entry !== undefined && entry.origin === 'subagent'
        })
        : false
      const selection = typeof props.useProjection === 'function' ? props.useProjection('modelSelection') : undefined
      const isChild = addressedChild === true || listedChild === true
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [errorDetail, setErrorDetail] = React.useState('')
      const writerRef = React.useRef(null)
      if (writerRef.current === null) writerRef.current = createMixWriter({ form })
      const writer = writerRef.current
      const writerState = React.useSyncExternalStore(writer.subscribe, writer.getSnapshot)
      const catalogStore = catalogStoreFor(remote)
      const catalog = React.useSyncExternalStore(catalogStore.subscribe, catalogStore.getSnapshot)
      const hiddenSet = useHiddenModels()
      const mixed = mixedRouteSelected(selection)
      const lock = snapshot.status !== 'ready' || snapshot.writable !== true
      const lockReason = snapshot.status === 'unavailable'
        ? t('mixUnavailable')
        : snapshot.status === 'loading'
          ? t('mixLoading')
          : lock ? t('mixReadOnly') : ''
      const sessions = writerState.desired !== null ? writerState.desired : entriesOf(snapshot)
      const mix = mixOfEntries(sessions, sessionId)
      const groups = filterHiddenGroups(catalog.groups, hiddenSet)
      const usableCount = catalog.status === 'ready'
        ? mix.length - orphanModels(mix, groups).length
        : mix.length
      const on = mixed && usableCount >= 2

      React.useEffect(() => {
        writer.sync()
      }, [writer, snapshot])
      React.useEffect(() => {
        writer.attach()
        return () => { void writer.detach() }
      }, [writer])
      React.useEffect(() => {
        if (!validSession || isChild) return undefined
        return catalogStore.activate()
      }, [validSession, isChild, catalogStore])
      React.useEffect(() => {
        setBusy(false)
        setError('')
        setErrorDetail('')
      }, [sessionId])
      React.useEffect(() => {
        if (mixed) {
          setError('')
          setErrorDetail('')
        }
      }, [mixed])

      if (!validSession || isChild) return null

      const start = async () => {
        if (busy || lock) return
        setBusy(true)
        setError('')
        setErrorDetail('')
        try {
          const scope = typeof getModelDirectories === 'function' ? getModelDirectories() : undefined
          const directory = scope !== null && scope !== undefined && typeof scope.directoryFor === 'function'
            ? scope.directoryFor(sessionId)
            : undefined
          if (directory === undefined || directory === null || typeof directory.select !== 'function') {
            const failure = new Error(t('quickStartNoSelection'))
            failure.visible = true
            throw failure
          }
          const before = catalogStore.getSnapshot()
          if (before.status === 'error') await catalogStore.retry()
          else await catalogStore.ensure()
          const cat = catalogStore.getSnapshot()
          const freshGroups = filterHiddenGroups(cat.groups, hiddenSet)
          if (cat.status === 'error' && freshGroups.length === 0) {
            const failure = new Error(t('catalogError'))
            failure.visible = true
            throw failure
          }
          const liveSessions = writer.getState().desired !== null ? writer.getState().desired : entriesOf(form.getSnapshot())
          const liveMix = mixOfEntries(liveSessions, sessionId)
          const liveUsable = liveMix.length - orphanModels(liveMix, freshGroups).length
          if (liveUsable < 2) {
            const candidates = recommendedModels(freshGroups, 8)
            const nextMix = [...liveMix]
            const seenRoutes = new Set(nextMix.map(item => routeKey(item.provider, item.model)))
            const seenVariants = new Set()
            for (const item of nextMix) {
              if (orphanModels([item], freshGroups).length > 0) continue
              const variant = variantKeyOfRoute(freshGroups, item.provider, item.model)
              if (variant !== '') seenVariants.add(variant)
            }
            let usable = liveUsable
            for (const pick of candidates) {
              if (usable >= 2) break
              const pickRoute = routeKey(pick.provider, pick.model)
              if (seenRoutes.has(pickRoute)) continue
              const variant = variantKeyOfRoute(freshGroups, pick.provider, pick.model)
              if (variant !== '' && seenVariants.has(variant)) continue
              nextMix.push(pick)
              seenRoutes.add(pickRoute)
              if (variant !== '') seenVariants.add(variant)
              usable += 1
            }
            if (usable < 2) {
              const failure = new Error(t('quickStartNeedTwo'))
              failure.visible = true
              throw failure
            }
            if (nextMix.length !== liveMix.length) {
              writer.dispatch(entries => withSessionModels(entries, sessionId, nextMix))
              await writer.whenIdle()
              const writeError = writer.getState().error
              if (writeError !== null && writeError !== undefined) {
                const failure = new Error(t('mixFailedRetry'))
                failure.visible = true
                throw failure
              }
            }
          }
          const current = directory.store !== undefined && directory.store !== null
            && typeof directory.store.getSnapshot === 'function'
            ? directory.store.getSnapshot().current
            : undefined
          const alreadyMixed = current !== null && current !== undefined
            && current.provider === MIXED_PROVIDER && current.model === MIXED_MODEL
          if (!alreadyMixed) {
            const result = await directory.select({ provider: MIXED_PROVIDER, model: MIXED_MODEL })
            if (result !== undefined && result !== null && result.ok === false) {
              const detail = result.error !== null && result.error !== undefined && typeof result.error.message === 'string'
                ? result.error.message
                : ''
              const code = result.error !== null && result.error !== undefined && typeof result.error.code === 'string'
                ? result.error.code
                : ''
              const held = code.includes('writer-held') || detail.includes('writer-held')
              const failure = new Error(held ? t('quickStartBusyStream') : (detail !== '' ? detail : t('quickStartError')))
              failure.visible = held || detail === ''
              throw failure
            }
          }
        } catch (failure) {
          const detail = messageOf(failure)
          setError(failure !== null && failure !== undefined && failure.visible === true
            ? (detail !== '' ? detail : t('quickStartError'))
            : t('quickStartError'))
          setErrorDetail(detail)
        } finally {
          setBusy(false)
        }
      }

      const label = busy
        ? (mixed ? t('quickStartFilling') : t('quickStartBusy'))
        : (mixed ? t('quickStartFill') : t('quickStart'))
      const detailTitle = errorDetail !== '' ? errorDetail : undefined

      return h('div', { className: 'mcQuickStartWrap' },
        h('style', null, CSS),
        on
          ? h('span', { className: 'mcQuickStartOn', role: 'status', title: t('quickStartOnHint') }, t('quickStartDone'))
          : h('button', {
            type: 'button',
            className: 'mcQuickStart',
            disabled: busy || lock,
            'aria-busy': busy ? 'true' : undefined,
            title: t('quickStartAria'),
            onClick: () => { void start() },
          }, label),
        lock && lockReason !== '' ? h('span', { className: 'mcQuickStartNote', role: 'status' }, lockReason) : null,
        error === '' ? null : h('span', { className: 'mcQuickStartError', role: 'alert', title: detailTitle }, error))
    }

    // ---------------------------------------------------------------------------
    // Plugin registration
    // ---------------------------------------------------------------------------

    return {
      inject: ['slots', 'locale', 'remote', 'remote.models', 'configForms'],
      // Exposed for the offline tests; the Host ignores unknown plugin keys.
      internals: {
        NS,
        ENTRY_ID,
        MIXED_PROVIDER,
        MIXED_MODEL,
        PRIORITY_ORDER,
        entriesOf,
        mixOfEntries,
        mixOf,
        modelsOf,
        isChatModel,
        effortsOf,
        effortStops,
        defaultEffortOf,
        routeKey,
        withModel,
        withSessionModels,
        isMixedRoute,
        mixedRouteSelected,
        currentStopIndex,
        priorityOf,
        chiefOf,
        recommendedModels,
        filterGroups,
        familyViewOf,
        filterFamilies,
        orphanModels,
        sameSessions,
        inlineMixState,
        createMixWriter,
        createCatalogStore,
        catalogStoreFor,
        createBalanceStore,
        balanceStoreFor,
        prettyGroupName,
        balanceTextOf,
        accountBalanceText,
        accountLocaleOf,
        groupBalanceText,
        InlineEffortHost,
        EffortSelect,
        QuickStartButton,
        officialModelName,
        variantKeyOfName,
        describeVariant,
        variantRows,
        filterHiddenGroups,
        variantKeyOfRoute,
        hiddenSetOf,
        readHiddenModels,
        normalizeRoutes,
        effectiveOrder,
        reorderRoute,
        writeRouting,
        RoutingSettingsPage,
      },
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'model-crew: copy dictionaries')

        let form
        try {
          form = ctx.configForms.get(ENTRY_ID)
        } catch {
          form = undefined
        }
        if (form === undefined) return

        // The traced `ctx.remote` proxy refuses `remote.account` without an
        // `remote.account` inject entry. Resolve the optional account face through
        // the unchecked `ctx.get` accessor instead, lazily on each balance read, so
        // the panel (and the relay balances) still loads without an account plugin
        // while the DeepSeek account balance works whenever the namespace exists.
        const accountFace = () => {
          try {
            return typeof ctx.get === 'function' ? ctx.get('remote.account') : undefined
          } catch {
            return undefined
          }
        }

        // Same lazy pattern for the session model-selection service: the quick
        // start button only needs it when clicked, and a profile without the
        // model picker must still load the rest of this plugin.
        const getModelDirectories = () => {
          try {
            return typeof ctx.get === 'function' ? ctx.get('modelDirectories') : undefined
          } catch {
            return undefined
          }
        }

        const registerPanel = name => {
          try {
            ctx.slots.inject(name, () => ctx.slots.register({
              name,
              id: 'model-crew',
              // Last in the root menu: after the built-in model/effort cells and the
              // agent-team entry (default order 0).
              order: 100,
              inject: () => ({
                t,
                form,
                remote: ctx.remote,
                locale: ctx.locale,
                accountFace,
              }),
            }, CrewModelsOptions))
          } catch {
            // No composer model menu (or no family picker slot) in this composition.
          }
        }
        // The shipped model menu's options slot. The bundled picker renders it.
        registerPanel('conversation.input.model.options')
        // dsh-model-family-picker replaces `conversation.input.model`; a slot
        // replacement cannot render the shipped `conversation.input.model.options`
        // child (its declaration belongs to the bundled seat), so the family
        // picker declares and renders `dsh-model-family-picker.options` instead
        // and we register the same panel there. Without this the mixed-model
        // roster/sliders vanish while the family picker is active.
        registerPanel('dsh-model-family-picker.options')

        // One-click start next to the composer: fill the roster and switch the
        // current conversation to the mixed route without opening the model menu.
        try {
          ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
            name: 'conversation.input.right',
            id: 'model-crew-quick-start',
            order: 60,
            label: () => t('quickStart'),
            inject: () => ({
              t,
              form,
              remote: ctx.remote,
              locale: ctx.locale,
              getModelDirectories,
            }),
          }, QuickStartButton))
        } catch {
          // No composer input-right slot in this composition.
        }

        // Adaptive routing settings page: arrange provider order per model
        // variant in Settings → Model routing.
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'model-crew-routing',
            order: 36,
            label: () => t('routingTitle'),
            inject: () => ({
              t,
              form,
              remote: ctx.remote,
              locale: ctx.locale,
              accountFace,
            }),
          }, RoutingSettingsPage))
        } catch {
          // No settings shell in this composition.
        }

        // Keep the family picker's routing config cache in sync: it reads the
        // live config form snapshot through this global whenever the picker
        // renders or a routing change is announced.
        try {
          if (typeof window !== 'undefined' && window !== null) {
            const bridge = () => {
              try { return form.getSnapshot() } catch { return undefined }
            }
            window.__dshModelCrewRoutingConfig = bridge
            if (typeof ctx.effect === 'function') {
              ctx.effect(() => () => {
                if (window.__dshModelCrewRoutingConfig === bridge) {
                  try { delete window.__dshModelCrewRoutingConfig } catch { /* already gone */ }
                }
              }, 'model-crew: routing bridge')
            }
            announceRoutingChanged()
          }
        } catch {
          // A global bridge is best-effort.
        }
      },
    }
  },
})
