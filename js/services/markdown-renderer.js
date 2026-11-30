/**
 * @module services/markdown-renderer
 * @description AI 伴读回复的最小 Markdown 渲染器（纯函数、零依赖、无构建）。
 *
 * 设计思想：
 *   - 安全第一：先整体 HTML 转义，再还原本模块自产的白名单标签，杜绝 XSS；
 *   - 覆盖面：AI 回复高频语法——标题(#~######)、**加粗**、*斜体*、`行内代码`、
 *     ```围栏代码块```、无序/有序列表、> 引用、--- 分隔线、段落换行；
 *   - 表格等复杂语法不在支持范围，保持纯文本原样输出（已转义，不裸奔）。
 *
 * 纯函数模块：零 DOM、零存储、零网络依赖，可被 Node 原生 import 直接驱动自测。
 */

import { escapeHtml } from '../core/format-utils.js';

/** 行内语法渲染：先转义，再依次还原 code / strong / em 白名单标签。 */
function renderInline(text) {
  let s = escapeHtml(text);
  s = s.replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s;
}

/**
 * 把 AI 伴读回复文本渲染为可直接用于 v-html 的安全 HTML。
 *
 * @param {string} markdown 原始 Markdown 文本（可能仍处于流式输出中）
 * @param {boolean} [streaming] 流式输出中时在末尾追加打字光标
 * @returns {string} 安全 HTML
 */
export function renderAssistantMarkdown(markdown, streaming = false) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
      paragraph = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块：整段转义进 <pre><code>，流式中未闭合围栏按开围栏容错到结尾
    if (/^\s*```/.test(line)) {
      flushParagraph();
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    // ATX 标题（# ~ ######）：契约要求渲染为加粗行
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flushParagraph();
      blocks.push(`<p class="ai-md-heading"><strong>${renderInline(heading[1])}</strong></p>`);
      i += 1;
      continue;
    }

    // 无序列表（- / * / +）
    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (!item) break;
        items.push(`<li>${renderInline(item[1])}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 有序列表（1. / 1、 / 1)）
    if (/^\s*\d+[.、)]\s+/.test(line)) {
      flushParagraph();
      const items = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*\d+[.、)]\s+(.*)$/);
        if (!item) break;
        items.push(`<li>${renderInline(item[1])}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 引用块（> 行连续归组）
    if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quotes = [];
      while (i < lines.length) {
        const quote = lines[i].match(/^\s*>\s?(.*)$/);
        if (!quote) break;
        quotes.push(quote[1]);
        i += 1;
      }
      blocks.push(`<blockquote class="ai-md-quote">${quotes.map(renderInline).join('<br>')}</blockquote>`);
      continue;
    }

    // 水平分隔线（--- / ***）
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushParagraph();
      blocks.push('<hr class="ai-md-hr">');
      i += 1;
      continue;
    }

    // 空行收束段落
    if (line.trim() === '') {
      flushParagraph();
      i += 1;
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph();

  let html = blocks.join('');
  if (streaming) html += '<span class="ai-md-caret">▍</span>';
  return html;
}
