/** Deterministic fixture parser, not a semantic model or a real DSH LLM adapter. */
export class MockExtractor {
  constructor() { this.calls = 0; }
  async extract(evidence) {
    this.calls++;
    const text = evidence.text.trim();
    if (/忘记.*(包管理器|package.?manager)/i.test(text)) return [{ kind: 'project', key: 'project.packageManager', action: 'forget' }];
    if (/忘记.*(回复语言|语言偏好)/.test(text)) return [{ kind: 'personal', key: 'response.language', action: 'forget' }];
    const pkg = text.match(/(?:项目|project).*?(?:使用|改用|用|uses?)\s*(pnpm|npm|yarn)\b/i);
    if (pkg) return [{ kind: 'project', key: 'project.packageManager', value: pkg[1].toLowerCase(), action: /更正|纠正|改用|改为|correct/i.test(text) ? 'correct' : 'remember', quote: text }];
    const lang = text.match(/偏好.*?(简体中文|中文|English).*?(?:回复|回答)/i);
    if (lang) return [{ kind: 'personal', key: 'response.language', value: /^english$/i.test(lang[1]) ? 'English' : lang[1], action: /更正|纠正|改为|correct/i.test(text) ? 'correct' : 'remember', quote: text }];
    const work = text.match(/(?:记住|remember).*?工作时间偏好(?:是|为)\s*([^。\n]{1,40})/i);
    if (work) return [{ kind: 'personal', key: 'work.hours', value: work[1], action: 'remember', quote: text }];
    return [];
  }
}
