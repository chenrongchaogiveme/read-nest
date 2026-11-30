/**
 * @module templates
 * @description Vue 根模板、全局注入样式及视图模板总装门面。
 */

import { APP_STYLE } from './app-style.js';
import { bookshelfTemplate } from './bookshelf-template.js';
import { readerTemplate } from './reader-template.js';
import { modalsTemplate } from './modals-template.js';

export { APP_STYLE };
export { bookshelfTemplate, readerTemplate, modalsTemplate };
export const APP_TEMPLATE = /* html */ `
<div v-cloak>
${bookshelfTemplate}

${readerTemplate}

${modalsTemplate}
</div>`;

/**
 * 校验三个视图模板与全局注入样式均已完整导出。
 *
 * @returns {Promise<boolean>} 校验通过返回 true
 */
export async function __testAppTemplateSuite() {
  const hasShelf = typeof bookshelfTemplate === 'string' && bookshelfTemplate.length > 50;
  const hasReader = typeof readerTemplate === 'string' && readerTemplate.length > 50;
  const hasModals = typeof modalsTemplate === 'string' && modalsTemplate.length > 50;
  const hasStyle = typeof APP_STYLE === 'string' && APP_STYLE.length > 0;
  const hasMobileBackdrop = readerTemplate.includes('data-testid="reader-mobile-backdrop"');
  const hasMobileDrawerClasses = readerTemplate.includes('wr-pane-left')
    && readerTemplate.includes('wr-pane-right')
    && readerTemplate.includes('wr-mobile-drawer-close');
  const hasMobileStyle = APP_STYLE.includes('@media (max-width: 768px)')
    && APP_STYLE.includes('.wr-pane.is-mobile-open')
    && APP_STYLE.includes('backdrop-filter: blur(4px)')
    && APP_STYLE.includes('background: var(--reader-scrim)')
    && APP_STYLE.includes('flex: 1 0 100% !important');
  const hasCharcoalImageFilter = APP_STYLE.includes(
    '.reader-shell[data-reader-theme="charcoal"] .wr-reader-main img',
  )
    && APP_STYLE.includes('filter: brightness(0.82) contrast(0.92)')
    && APP_STYLE.includes('.wr-reader-main img:hover')
    && !APP_STYLE.includes('[data-reader-theme="charcoal"] img {');
  const hasSettingsThemeTokens = APP_STYLE.includes('.wr-settings-modal')
    && APP_STYLE.includes('.wr-settings-modal[data-settings-context="shelf"]')
    && APP_STYLE.includes('--settings-bg-page: var(--shelf-bg-card)')
    && APP_STYLE.includes('--settings-bg-input: var(--shelf-bg-elevated)')
    && APP_STYLE.includes('--settings-bg-input: var(--reader-bg-elevated)')
    && APP_STYLE.includes('--settings-text-main: var(--shelf-text-primary)')
    && APP_STYLE.includes('--settings-border: var(--shelf-border-color)');
  const hasShelfDarkOverhaul = APP_STYLE.includes('.wr-shelf-rim')
    && APP_STYLE.includes('.wr-shelf-acrylic')
    && APP_STYLE.includes('.wr-shelf-bento')
    && APP_STYLE.includes('filter:brightness(0.88) contrast(0.95)')
    && APP_STYLE.includes('var(--shelf-cover-veil)')
    && bookshelfTemplate.includes('wr-shelf-bento')
    && bookshelfTemplate.includes('wr-shelf-acrylic')
    && bookshelfTemplate.includes('wr-shelf-cover');
  const hasRediscoverWidget = bookshelfTemplate.includes('wr-stage-container')
    && bookshelfTemplate.includes('micro-action-btn')
    && bookshelfTemplate.includes('wr-shelf-pulse')
    && bookshelfTemplate.includes('rotateNextStaleBook')
    && bookshelfTemplate.includes('tipTitle')
    && APP_STYLE.includes('.wr-stage-container')
    && APP_STYLE.includes('.micro-action-btn')
    && APP_STYLE.includes('.book-spine-mini');
  const hasBoardHeaderCompaction = bookshelfTemplate.includes('min-w-0 truncate whitespace-nowrap')
    && bookshelfTemplate.includes(':title="b.title"')
    && bookshelfTemplate.includes('shrink-0 flex items-center gap-1 whitespace-nowrap')
    && bookshelfTemplate.includes('更多 ↗')
    && !bookshelfTemplate.includes('查看更多榜单 ↗')
    && bookshelfTemplate.includes('text-[9px] leading-none whitespace-nowrap');
  const hasSyncStatusPill = bookshelfTemplate.includes('wr-sync-pill')
    && bookshelfTemplate.includes('handleSyncStatusClick')
    && bookshelfTemplate.includes('syncStatus.tone')
    && !bookshelfTemplate.includes('☁️ 同步')
    && APP_STYLE.includes('.wr-sync-pill');
  const hasAiDockIcons = readerTemplate.includes('M10 4v12M4 10h12')
    && readerTemplate.includes('M10 15V5M5 10l5-5 5 5')
    && readerTemplate.includes('<rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />');
  const hasAiDockDismiss = readerTemplate.includes('@focus="closeAIInputMention()"')
    && readerTemplate.includes('@click="closeAIInputMention()"');
  const hasSessionDrawer = readerTemplate.includes('ai-session-drawer-trigger')
    && readerTemplate.includes('sessionGroups')
    && readerTemplate.includes('📑 会话 (')
    && readerTemplate.includes('max-w-[104px]')
    && readerTemplate.includes('ai-session-tabs')
    && readerTemplate.includes('ai-new-session-btn')
    && readerTemplate.includes(':data-session-id="session.id"')
    && readerTemplate.includes('@click="addChatSession()"')
    && readerTemplate.includes('toggleSessionGroup')
    && readerTemplate.includes('▼')
    && readerTemplate.includes('▶')
    && APP_STYLE.includes('.ai-session-item.is-active')
    && APP_STYLE.includes('.ai-session-group-header');
  const hasNoteQuoteClamp = readerTemplate.includes('line-clamp-3 text-ellipsis overflow-hidden')
    && readerTemplate.includes(':title="n.quote"')
    && readerTemplate.includes('isLongNoteQuote(n)')
    && readerTemplate.includes('max-h-60 overflow-y-auto')
    && readerTemplate.includes('toggleNoteQuoteExpanded(n)');
  const hasRecentReadSidebar = bookshelfTemplate.includes("section.key === 'recentRead'")
    && bookshelfTemplate.includes('recentReadLabel(book)')
    && bookshelfTemplate.includes('暂无阅读记录');
  const hasPeriodSelectClass = bookshelfTemplate.includes('wr-shelf-select w-full md:w-auto');
  const hasQuoteEventGuard = readerTemplate.includes('@click.stop="clearActiveSessionQuote()"');
  // D-08 遮罩 Token 收敛：书架/模态产物必须使用语义变量，遮罩容器不得残留硬编码
  const overlayTagPattern = /<div[^>]*fixed inset-0[^>]*>/g;
  const scrimOverlayTags = [
    ...bookshelfTemplate.matchAll(overlayTagPattern),
    ...modalsTemplate.matchAll(overlayTagPattern),
  ].map((match) => match[0]);
  const hasScrimTokens = bookshelfTemplate.includes('var(--shelf-scrim)')
    && bookshelfTemplate.includes('var(--modal-scrim)')
    && modalsTemplate.includes('var(--modal-scrim)')
    && scrimOverlayTags.length >= 6
    && scrimOverlayTags.every((tag) => !/bg-black\/|rgba\(0,\s*0,\s*0/.test(tag));
  // D-05 批注弹窗 @keydown 必须显式传递 $event 实参
  const commentAnchor = readerTemplate.indexOf('state.readerComment.open');
  const commentBlock = commentAnchor >= 0
    ? readerTemplate.slice(commentAnchor, readerTemplate.indexOf('</section>', commentAnchor))
    : '';
  const commentKeydownHandlers = [...commentBlock.matchAll(/@keydown[^=]*="([^"]*)"/g)].map((match) => match[1]);
  const hasCommentKeydownEvent = commentKeydownHandlers.length >= 3
    && commentKeydownHandlers.every((handler) => handler.includes('($event)'));
  return hasShelf && hasReader && hasModals && hasStyle
    && hasMobileBackdrop && hasMobileDrawerClasses && hasMobileStyle
    && hasCharcoalImageFilter && hasSettingsThemeTokens && hasShelfDarkOverhaul && hasBoardHeaderCompaction && hasSyncStatusPill
    && hasRediscoverWidget && hasAiDockIcons && hasAiDockDismiss && hasSessionDrawer && hasQuoteEventGuard && hasNoteQuoteClamp && hasRecentReadSidebar && hasPeriodSelectClass
    && hasScrimTokens && hasCommentKeydownEvent;
}
