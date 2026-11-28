import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { EGO_DEFAULTS, type EgoConfigSection } from './config.ts';
import { EGO_TOOL_DECLS } from './tools.ts';
import { EgoWorld } from './world.ts';
export const EGO: WorldDefinition<EgoConfigSection> = {
  id: 'ego', label: 'Ego 浏览器', defaults: () => structuredClone(EGO_DEFAULTS),
  configOptions: (kind, language) => kind !== 'ego-connection' ? [] : [
    { value: 'auto', label: language.startsWith('zh') ? '自动选择（推荐）' : 'Automatic (recommended)' },
    { value: 'helper', label: language.startsWith('zh') ? '普通权限助手（宿主可用管理员权限）' : 'Ordinary-permission helper (host can stay elevated)' },
    { value: 'direct', label: language.startsWith('zh') ? '直接连接（宿主须用普通权限）' : 'Direct (ordinary-permission host)' },
  ],
  create: ctx => new EgoWorld({
    cfg: ctx.cfg, timezone: ctx.timezone, dataDir: ctx.dataDir, botDir: ctx.botDir,
    secret: name => ctx.secret(name), storeSecret: (name, value) => ctx.storeSecret(name, value),
    persistSearch: search => ctx.persist({ search }),
  }),
  describe: {
    tools: describeTools(EGO_TOOL_DECLS, {
      ego_open: { zh: '在专用 Space 打开网页或 BV 视频。', en: 'Open a web page or Bilibili video in the dedicated Space.' },
      ego_navigate: { zh: '让已有页面转到新地址。', en: 'Navigate a managed page.' },
      ego_tabs: { zh: '列出专用 Space 的页面。', en: 'List tabs in the dedicated Space.' },
      ego_read: { zh: '读取可分页的网页结构与操作引用，页面求值超时后仍可只读诊断。', en: 'Read a paginated semantic snapshot, including diagnosis after a page-evaluation timeout.' },
      ego_click: { zh: '点击网页元素并报告弹出页。', en: 'Click an element and report popup pages.' },
      ego_fill: { zh: '填写网页输入框。', en: 'Fill an input.' },
      ego_upload: { zh: '用工作区文件填入网页上传框或文件选择器。', en: 'Select a workspace file for a page upload.' },
      ego_download: { zh: '从网页下载文件为附件，可用 save_blob 存进工作区。', en: 'Download a page file as an attachment that save_blob can keep in the workspace.' },
      ego_press: { zh: '向元素发送按键。', en: 'Send keys to an element.' },
      ego_scroll: { zh: '滚动网页。', en: 'Scroll a page.' },
      ego_wait: { zh: '在宿主等待，不执行页面脚本或阻塞视频采样。', en: 'Wait in the host without page evaluation or blocking video sampling.' },
      ego_evaluate: { zh: '在受管网页中使用该页的登录态执行任意 JavaScript。默认开启，可在 Ego 配置中关闭。', en: 'Run arbitrary JavaScript with the managed page’s signed-in access. On by default. The operator can disable it in Ego settings.' },
      ego_shot: { zh: '获取网页当前视口的图片附件。', en: 'Capture the page viewport as an attachment.' },
      ego_close: { zh: '关闭 bot 创建的页面。', en: 'Close an agent-created page.' },
      ego_handoff: { zh: '将 Space 交给操作员并停止操作。', en: 'Hand control to the operator and stop commands.' },
      ego_video: { zh: 'look 取当前画面。watch 按段采帧，附上可用字幕和弹幕文字。tune 可调整采样和弹幕开关。', en: 'look captures now. watch delivers scene mosaics with available subtitles and danmaku. tune changes sampling or danmaku.' },
      ego_bilibili: { zh: '搜索 B 站视频、查看推荐与评论。', en: 'Search Bilibili, list related videos and comments.' },
      ego_search: { zh: '搜索网页或查询梗的含义与出处。', en: 'Search the web or find evidence for a meme’s meaning and origin.' },
    }),
    events: [
      { type: 'ego.result', description: { zh: '浏览器或搜索工具返回的外部内容及附件。', en: 'External content and attachments from browser or search tools.' } },
      { type: 'ego.state', description: { zh: '连接、接管或恢复状态。', en: 'Connection, control handoff or resume state.' } },
      { type: 'ego.video.state', description: { zh: '视频播放与观看状态。', en: 'Playback and observation state.' } },
      { type: 'ego.video.scene', description: { zh: '显式观看期间每段时间的多帧拼图、可用字幕与弹幕文字。', en: 'Multi-frame interval mosaics, available subtitles and danmaku text during explicit watching.' } },
    ],
  },
};
