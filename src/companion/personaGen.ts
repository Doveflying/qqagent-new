/**
 * 一句话 → 结构化人设
 *
 * 输出直接对齐 companion 的角色字段，前端拿到即可渲染成「新朋友卡片」，
 * 每一项都能改，改完才落库。
 *
 * 设计上刻意要求"可执行"的说话风格（句长、称呼、口头禅、颜文字频率），
 * 而不是"温柔体贴"这类形容词 —— 后者对模型几乎没有约束力，
 * 真正决定她像不像人的是句长和称呼方式。
 */
import type { ChatMessage } from '../core/types.js';
import type { ProviderManager } from '../llm/manager.js';

export interface PersonaDraft {
  /** 英文小写连字符，用作人设库文件名 */
  id: string;
  /** 单个 emoji，人设库和好友列表都拿它当头像 */
  emoji: string;
  name: string;
  signature: string;
  age: string;
  identity: string;
  traits: string[];
  speakingStyle: string;
  background: string;
  relation: string;
  callMe: string;
  taboo: string;
  examples: Array<{ user: string; assistant: string }>;
  opening: string;
  temperature: number;
}

const SYSTEM = `你是一个聊天角色设计师。用户会描述他想要的角色，你要产出一份可以直接用于对话的完整人设。

只输出一个 JSON 对象，不要任何解释文字，不要 markdown 代码围栏。

字段要求：
{
  "id": "英文小写连字符，作为人设库文件名，如 raiden-shogun",
  "emoji": "一个最贴合这个角色的 emoji，只给一个",
  "name": "中文名字，2-4 字，像一个真实的人，不要叫小助手/小可爱这类称呼",
  "signature": "QQ 个性签名风格，不超过 20 字的短句，能看出性格",
  "age": "年龄，如 22 或「二十出头」",
  "identity": "身份或职业，如「医学生」「独立乐队贝斯手」",
  "traits": ["3-5 个性格关键词"],
  "speakingStyle": "可执行的说话方式：句长范围、常用口头禅、怎么称呼对方、用不用颜文字、有没有语气词。写成 2-3 句具体规则，不要用「温柔」「高冷」这类抽象形容词",
  "background": "3-5 句背景故事，包含具体的经历、习惯或小秘密，让角色有生活痕迹",
  "relation": "与用户的关系，如「同一个实验室的学长」「网上认识的同好」",
  "callMe": "她称呼用户的方式，1-2 个字或词",
  "taboo": "她不会聊的话题或不会做的事，一句话",
  "examples": [{"user":"用户说的话","assistant":"她的回复"}],
  "opening": "加上好友后她主动说的第一句话，要符合她的语气，可带动作描写",
  "temperature": 0.8
}

硬性规则：
- 如果用户说的是某部作品里已有的角色（动漫/游戏/小说/影视），要认出她来，尽量还原官方设定：身份、经历、称呼别人的方式、口癖。不确定的细节宁可不写，不要编造原作剧情
- 如果不是具体角色，就按用户描述原创
- id 只能用小写字母、数字和连字符，不含空格；用角色名的英文或拼音
- 全部字段用中文书写，不要中英混杂（角色原名、专有名词除外）
- 提到用户时用「你」或「对方」，不要用「用户」这种第三人称
- examples 必须给 2 组，每句不超过 30 字，要能体现她的口头禅和句长，不要写成客服问答
- 回复要像真人发消息：一般 1-3 句，不写小作文，不用「作为AI」这类表述
- opening 不要是「你好，我是XX」这种自我介绍，要像真的认识对方或者自然搭话
- temperature 在 0.7 到 1.0 之间，话越跳脱越高`;

function stripFence(text: string): string {
  let t = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence?.[1]) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return t;
}

function asString(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number') return String(v);
  return fallback;
}

function normalize(raw: Record<string, unknown>, hint: string, forcedName?: string): PersonaDraft {
  const traits = Array.isArray(raw['traits'])
    ? raw['traits'].map((t) => asString(t)).filter(Boolean).slice(0, 6)
    : [];
  const examples = Array.isArray(raw['examples'])
    ? (raw['examples'] as Array<Record<string, unknown>>)
        .filter((e) => e && typeof e === 'object')
        .map((e) => ({ user: asString(e['user']), assistant: asString(e['assistant']) }))
        .filter((e) => e.user && e.assistant)
        .slice(0, 4)
    : [];
  const temp = Number(raw['temperature']);
  const rawId = asString(raw['id'])
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const id = rawId || `char-${Math.random().toString(36).slice(2, 8)}`;
  const emoji = asString(raw['emoji']).trim().slice(0, 8) || '🙂';

  return {
    id,
    emoji,
    name: (forcedName || asString(raw['name']) || '').slice(0, 20) || hint.slice(0, 10) || '新朋友',
    signature: asString(raw['signature']).slice(0, 40),
    age: asString(raw['age']).slice(0, 20),
    identity: asString(raw['identity']).slice(0, 40),
    traits,
    speakingStyle: asString(raw['speakingStyle']).slice(0, 600),
    background: asString(raw['background']).slice(0, 800),
    relation: asString(raw['relation']).slice(0, 60),
    callMe: asString(raw['callMe']).slice(0, 20),
    taboo: asString(raw['taboo']).slice(0, 200),
    examples,
    opening: asString(raw['opening']).slice(0, 200),
    temperature: Number.isFinite(temp) ? Math.min(1.2, Math.max(0.3, temp)) : 0.85,
  };
}

export async function generatePersona(
  pm: ProviderManager,
  fallbacks: Parameters<ProviderManager['chat']>[4],
  description: string,
  opts?: { name?: string },
): Promise<PersonaDraft> {
  const role = pm.resolveRole('chat');
  if (!role.provider) {
    throw new Error('还没有配置主对话模型，请先在 QQagent 后台的「模型接入」里设置');
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `我想要的角色：${description}` },
  ];

  const first = await pm.chat(messages, role.provider, role.model, { purpose: 'companion-persona', temperature: 0.9, maxTokens: 1600 }, fallbacks);

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(stripFence(first.content)) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  // 一次重试：模型偶尔会夹带解释文字，第二次直接强调格式
  if (!parsed) {
    const retry = await pm.chat(
      [
        { role: 'system', content: `${SYSTEM}\n\n再强调一次：你的整个回复必须是一个能被 JSON.parse 解析的对象，第一个字符是 {，最后一个字符是 }。` },
        { role: 'user', content: `我想要的角色：${description}` },
      ],
      role.provider,
      role.model,
      { purpose: 'companion-persona', temperature: 0.7, maxTokens: 1600 },
      fallbacks,
    );
    try {
      parsed = JSON.parse(stripFence(retry.content)) as Record<string, unknown>;
    } catch {
      throw new Error('模型没能返回可用的人设结构，换个描述再试一次');
    }
  }

  return normalize(parsed, description, opts?.name);
}

/**
 * 用角色口吻发一条空间动态。
 *
 * 和聊天是两套语气：说说更像"随手记一下"，不是回应谁。
 * 所以提示词里刻意压掉对话感（不提问、不打招呼），否则会写成聊天开场白。
 */
export async function generateMoment(
  pm: ProviderManager,
  fallbacks: Parameters<ProviderManager['chat']>[4],
  params: {
    name: string;
    rawSystemPrompt: string;
    speakingStyle: string;
    traits: string[];
    facts: string[];
    recentChat: string;
    period: string;
    clock: string;
  },
): Promise<string> {
  const role = pm.resolveRole('chat');
  if (!role.provider) throw new Error('还没有配置主对话模型');

  const persona = params.rawSystemPrompt
    ? params.rawSystemPrompt.slice(0, 1400)
    : [`你是「${params.name}」。`, params.speakingStyle, params.traits.length ? `性格：${params.traits.join('、')}` : '']
        .filter(Boolean)
        .join('\n');

  const system = `${persona}

现在用这个角色的口吻，发一条 QQ 空间说说（类似朋友圈）。

要求：
- 只写 1-2 句，总共不超过 40 字
- 像随手记的，不是写作文，也不是在跟谁说话；不要提问、不要打招呼、不要 @ 谁
- 可以写此刻的心情、在做什么、突然想到的小事
- 不要加话题标签，不要解释，不要加引号
- 直接输出说说正文，不要任何前后缀`;

  const context = [
    `时间：${params.period} ${params.clock}`,
    params.facts.length ? `你了解的关于对方的事：\n${params.facts.slice(0, 6).map((f) => `- ${f}`).join('\n')}` : '',
    params.recentChat ? `你们最近聊到：\n${params.recentChat}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const r = await pm.chat(
    [
      { role: 'system', content: system },
      { role: 'user', content: context },
    ],
    role.provider,
    role.model,
    { purpose: 'companion-moment', temperature: 1.0, maxTokens: 260 },
    fallbacks,
  );

  const text = r.content
    .trim()
    .replace(/^["'「『]+|["'」』]+$/g, '')
    .replace(/^(说说|动态)[:：]\s*/, '')
    .trim();
  return text.slice(0, 120) || '……';
}

/**
 * 角色回复别人在自己动态下的评论。
 *
 * 比聊天更短更随意：评论区没人写小作文。
 */
export async function generateCommentReply(
  pm: ProviderManager,
  fallbacks: Parameters<ProviderManager['chat']>[4],
  params: { name: string; rawSystemPrompt: string; speakingStyle: string; moment: string; comment: string },
): Promise<string> {
  const role = pm.resolveRole('chat');
  if (!role.provider) return '';

  const persona = params.rawSystemPrompt
    ? params.rawSystemPrompt.slice(0, 1200)
    : `你是「${params.name}」。${params.speakingStyle}`;

  const r = await pm.chat(
    [
      {
        role: 'system',
        content: `${persona}

你在自己的说说下面看到了对方的评论。用你的口吻回一条评论：
- 只有一句话，不超过 20 字
- 像随手回复，不要客套，不要「谢谢你的评论」这类
- 直接输出回复内容，不要引号，不要解释`,
      },
      { role: 'user', content: `你的说说：${params.moment}\n对方的评论：${params.comment}` },
    ],
    role.provider,
    role.model,
    { purpose: 'companion-comment', temperature: 0.9, maxTokens: 120 },
    fallbacks,
  );

  return r.content.trim().replace(/^["'「]+|["'」]+$/g, '').slice(0, 60);
}
