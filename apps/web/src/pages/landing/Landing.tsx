import { LANGS, useLang, useT } from '../../i18n';
import roomZh from '../../assets/landing/room-zh.webp';
import roomEn from '../../assets/landing/room-en.webp';
import taskZh from '../../assets/landing/task-zh.webp';
import taskEn from '../../assets/landing/task-en.webp';
import calendarZh from '../../assets/landing/calendar-zh.webp';
import calendarEn from '../../assets/landing/calendar-en.webp';
import phoneZh from '../../assets/landing/room-phone-zh.webp';
import phoneEn from '../../assets/landing/room-phone-en.webp';
import './Landing.css';

/**
 * The public front page of Super Agent (superagent4u.com), shown to visitors who are not signed in. The product is
 * the brand; INNOPRO, the company behind it, is named once in the footer. Every picture is a screenshot of the real
 * app on sample data; the conversation in "how it works" is written out, and shows what the room really does with one
 * message that holds work for two employees. It leads to a free-pilot request (an email) or to sign-in.
 */
const PILOT_MAIL = 'hello@innopro.co.nz';
const SITE = 'superagent4u.com';

const SHOTS = {
  zh: { room: roomZh, task: taskZh, calendar: calendarZh, phone: phoneZh },
  en: { room: roomEn, task: taskEn, calendar: calendarEn, phone: phoneEn },
};

const TEXT = {
  zh: {
    title: 'Super Agent：你的数字员工团队', language: '界面语言', home: 'Super Agent 首页', menu: '页面导航',
    navWork: '怎么干活', navWhere: '在哪干活', navControl: '谁说了算', navPilot: '免费试点', signIn: '登录',
    kicker: '数字员工团队',
    h1: '把活说出来，|数字员工去做完',
    lead: '在群里说一句话，Super Agent 分给对的数字员工。它们在你自己的电脑上把事做完，再回来向你汇报。',
    apply: '申请免费试点', terms: '首期免费，只招少量新西兰本地企业。',
    roomAlt: 'Super Agent 的群：左边是数字员工，中间是派活和回报的对话，右边是任务进度。',

    workTitle: '一句话，怎么变成做完的事',
    workLead: '你像在工作群里一样说话。谁该做、先做哪步、做到哪了，Super Agent 负责。',
    step1: '说一句话', step1d: '在群里说，或者和某位员工私聊。@ 不 @ 都可以。',
    step2: '分给对的员工', step2d: '一句话里有几个人的活，就拆成几件；前一步做完，后一步自己接上。',
    step3: '做完来汇报', step3d: '员工在对话里回报结果。没做成会直说，不会算作完成。',
    demoLabel: '群里的一段对话（示意）',
    demoYou: '你', demoAgent: 'Super Agent', demoA: '浏览员工', demoB: '创作员工',
    demo1: '把最火的那条视频点开，文案和风格总结发群里，然后 @创作员工 接着做一条视频和封面',
    demo2: '已分给 2 位数字员工。@浏览员工：打开视频并总结。@创作员工：按总结做视频和封面（等上一步完成后自动开始）',
    demo3: '总结好了：三步讲清报税，快节奏口播，大字幕，结尾引导关注。',
    demo4: '收到上一步的总结，开始做视频和封面。',
    tagTask: '任务', tagReport: '回报', tagWorking: '进行中',

    proofTitle: '每件事都查得到',
    proofLead: '谁在做、做到哪、依据是什么，点开任务就看到。',
    taskAlt: '任务详情：订单核对的来源消息、状态、权限和回报结果。',

    whereTitle: '在你自己的电脑上干活',
    whereLead: '数字员工不是聊天窗口。它们用你的电脑、你的账号、你已经在用的系统。',
    w1: '你的电脑', w1d: '装上 Link，员工就在这台电脑上用 Claude Code 或 Codex 干活，直接用电脑里的项目和文件。',
    w2: '浏览器', w2d: '打开网页、登录、填表、发帖，像你自己坐在电脑前一样操作。',
    w3: '邮件和资料', w3d: '客户来信变成任务；手册、价格表、数据库都能读，回答带出处。',
    w4: '业务系统', w4d: 'CRM、ERP、Microsoft 365 通过 MCP 连接，不用换系统。',

    calTitle: '到点自己开工',
    calLead: '每天、每周、每月固定要做的事，排进日历，按时交给对应的员工。',
    cal1t: '每天 08:30', cal1: '检查新订单',
    cal2t: '每周一 09:00', cal2: '出销售周报',
    cal3t: '每月最后一天 17:00', cal3: '应收对账',
    calNote: '这类流程可以从你的资料里找出来，你确认后才启用。',
    calAlt: '日历周视图：每天 08:30 的新订单检查排给订单专员。',

    controlTitle: '花钱的事，一定先问你',
    controlLead: '付款、转账、汇款永远等你点头。其余的放多开，你给每位员工单独定。',
    m1: '严格', m1d: '只有读文件和搜索直接执行，其他都等你批准。',
    m2: '标准', m2d: '读、查、在项目里改文件直接做；运行命令、改数据、发邮件等你批准。',
    m3: '全部放行', m3d: '全部直接执行。发邮件前仍然可以要求先问你。',
    controlNote: '公司可以设一个上限，任何电脑上的员工都不会超过它。每一步都留记录。',

    pilotTitle: '首期免费试点',
    pilotLead: '我们帮你把第一批数字员工用起来，你告诉我们哪里好用、哪里不好用。',
    pilot1: '一对一梳理你的业务流程', pilot2: '配置第一批数字员工和定时流程', pilot3: '接入你的邮箱和业务系统', pilot4: '上线后持续陪跑和调整',
    pilotFit: '适合员工 2 到 50 人、流程多、重复工作多的新西兰本地企业。',
    pilotMail: '也可以直接写信到 {mail}',
    phoneAlt: '手机上的群：同样可以派活、看回报。',
    phoneCap: '手机上也能派活、看回报。',

    qaTitle: '常见问题',
    q1: '要换掉现在的系统吗？', a1: '不用。数字员工直接连你现有的邮箱和系统。',
    q2: '要会写代码吗？', a2: '不用。派活就是说一句话，授权时页面会引导你。',
    q3: '数字员工会自己乱花钱吗？', a3: '不会。付款、转账、汇款都要你确认才执行。',
    q4: '数字员工在哪里运行？', a4: '在你自己的电脑上，用你已经有的 Claude Code 或 Codex。',
    q5: '试点怎么收费？', a5: '首期免费，名额有限，只需要你真实使用并反馈。',

    endTitle: '人少事多的公司，也能有一支干活的团队',
    by: 'INNOPRO 出品', legal: '© 2026 INNOPRO，新西兰',
    mailSubject: '申请 Super Agent 首期免费试点',
    mailBody: '公司名称：\n所在城市：\n行业：\n员工人数：\n最想交给数字员工的工作：\n联系人与电话：\n',
  },
  en: {
    title: 'Super Agent: your team of digital employees', language: 'Language', home: 'Super Agent home', menu: 'Page sections',
    navWork: 'How it works', navWhere: 'Where they work', navControl: 'Who decides', navPilot: 'Free pilot', signIn: 'Sign in',
    kicker: 'A team of digital employees',
    h1: 'Say what you need.|Your digital team gets it done.',
    lead: 'Write one message in a group. Super Agent gives it to the right digital employees. They do the work on your own computers and report back.',
    apply: 'Apply for the free pilot', terms: 'Free first phase, for a few New Zealand businesses.',
    roomAlt: 'A Super Agent group: digital employees on the left, the conversation where work is assigned and reported in the middle, task progress on the right.',

    workTitle: 'From one message to finished work',
    workLead: 'You talk as you would in a work chat. Super Agent keeps track of who does what, in which order, and how far it got.',
    step1: 'Say it', step1d: 'In a group, or in a chat with one employee. With an @name or without.',
    step2: 'The right employee gets it', step2d: 'Work for several employees is split. When one step is done, the next starts by itself.',
    step3: 'They report back', step3d: 'The result arrives in the conversation. Work that failed is reported as failed, never as done.',
    demoLabel: 'A conversation in a group (illustration)',
    demoYou: 'You', demoAgent: 'Super Agent', demoA: 'Browser employee', demoB: 'Creative employee',
    demo1: 'Open the most popular video and post its script and style here, then @Creative employee make a video and a cover from it',
    demo2: 'Split between 2 digital employees. @Browser employee: open the video and summarise it. @Creative employee: make the video and cover from the summary (starts by itself when the first step is done)',
    demo3: 'Summary: tax return in three steps, fast voice-over, large captions, ends by asking for a follow.',
    demo4: 'Got the summary from the step before. Starting on the video and cover.',
    tagTask: 'Task', tagReport: 'Report', tagWorking: 'Working',

    proofTitle: 'Every task can be checked',
    proofLead: 'Who has it, how far it got and what it was based on: open the task.',
    taskAlt: 'Task details: the source message, status, permissions and reported result of an order check.',

    whereTitle: 'They work on your own computers',
    whereLead: 'A digital employee is not a chat window. It uses your computer, your accounts and the systems you already have.',
    w1: 'Your computer', w1d: 'Install Link and the employee works on that computer with Claude Code or Codex, on the projects and files already there.',
    w2: 'The browser', w2d: 'It opens pages, signs in, fills forms and posts, as you would at the keyboard.',
    w3: 'Email and documents', w3d: 'Customer email becomes a task. Manuals, price lists and databases are read, with sources in every answer.',
    w4: 'Business systems', w4d: 'CRM, ERP and Microsoft 365 connect over MCP. No system to replace.',

    calTitle: 'Work that starts on time',
    calLead: 'Daily, weekly and monthly jobs go on a calendar and start with the right employee.',
    cal1t: 'Every day 08:30', cal1: 'New-order check',
    cal2t: 'Mondays 09:00', cal2: 'Weekly sales report',
    cal3t: 'Last day of the month 17:00', cal3: 'Receivables check',
    calNote: 'Super Agent can find these routines in your documents. Nothing runs until you switch it on.',
    calAlt: 'Calendar week view: the 08:30 new-order check assigned to the order coordinator each day.',

    controlTitle: 'Spending money always waits for you',
    controlLead: 'Payments and transfers never run without your yes. How free the rest is, you set for each employee.',
    m1: 'Strict', m1d: 'Only reading and searching run on their own. Everything else waits for you.',
    m2: 'Standard', m2d: 'Reading, searching and editing project files run. Commands, changes to data and email wait for you.',
    m3: 'Allow all', m3d: 'Everything runs without asking. You can still have email wait for you.',
    controlNote: 'The company can set a limit that no employee on any computer goes past. Every step is recorded.',

    pilotTitle: 'The free pilot',
    pilotLead: 'We get your first digital employees working. You tell us what works and what does not.',
    pilot1: 'A one-to-one review of your processes', pilot2: 'Your first digital employees and schedules', pilot3: 'Your mailbox and business systems connected', pilot4: 'Ongoing help after go-live',
    pilotFit: 'For New Zealand businesses of 2 to 50 people with many processes and repeat work.',
    pilotMail: 'Or write to {mail}',
    phoneAlt: 'A group on a phone: assign work and read reports.',
    phoneCap: 'Assign work and read reports from your phone.',

    qaTitle: 'Questions',
    q1: 'Do we replace our systems?', a1: 'No. Employees connect to the mailbox and systems you have.',
    q2: 'Do we need to code?', a2: 'No. You assign work in a message; sign-ins are guided.',
    q3: 'Will it spend money on its own?', a3: 'No. Payments and transfers wait for your confirmation.',
    q4: 'Where do the employees run?', a4: 'On your own computers, with the Claude Code or Codex you already have.',
    q5: 'What does the pilot cost?', a5: 'Nothing in the first phase. We ask for real use and feedback.',

    endTitle: 'A small company can still have a team that gets work done',
    by: 'Made by INNOPRO', legal: '© 2026 INNOPRO, New Zealand',
    mailSubject: 'Super Agent free pilot application',
    mailBody: 'Company:\nCity:\nIndustry:\nNumber of staff:\nWork you would most like digital employees to take on:\nContact name and phone:\n',
  },
};

/** The mark: one coordinator and the employees it hands work to. */
function Mark({ size = 28 }: { size?: number }) {
  return (
    <svg className="lp-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect width="32" height="32" rx="9" fill="var(--color-accent)" />
      <g stroke="var(--color-accent-ink)" strokeWidth="2" strokeLinecap="round" fill="none">
        <path d="M16 14 9 22M16 14v9M16 14l7 8" />
      </g>
      <circle cx="16" cy="10.5" r="3.5" fill="var(--color-accent-ink)" />
      <g fill="var(--color-accent-ink)"><circle cx="9" cy="23" r="2" /><circle cx="16" cy="23.5" r="2" /><circle cx="23" cy="23" r="2" /></g>
    </svg>
  );
}

function Shot({ src, alt, w, h, priority = false, className = '' }: { src: string; alt: string; w: number; h: number; priority?: boolean; className?: string }) {
  return (
    <figure className={`lp-shot ${className}`} data-slot={className || 'shot'} data-kind="product">
      <img src={src} alt={alt} width={w} height={h} decoding="async" {...(priority ? { fetchPriority: 'high' as const } : { loading: 'lazy' as const })} />
    </figure>
  );
}

export function Landing({ onSignIn }: { onSignIn: () => void }) {
  const t = useT(TEXT);
  const [lang, setLang] = useLang();
  const shots = SHOTS[lang];
  const mail = `mailto:${PILOT_MAIL}?subject=${encodeURIComponent(t('mailSubject'))}&body=${encodeURIComponent(t('mailBody'))}`;
  document.title = t('title');

  return (
    <div className="lp" lang={lang === 'zh' ? 'zh-CN' : 'en'}>
      <header className="lp-nav">
        <div className="container lp-nav-row">
          <a className="lp-brand" href="#home" aria-label={t('home')}>
            <Mark />
            <b className="lp-wordmark">Super Agent</b>
          </a>
          <nav className="lp-links" aria-label={t('menu')}>
            <a href="#lp-work">{t('navWork')}</a>
            <a href="#lp-where">{t('navWhere')}</a>
            <a href="#lp-control">{t('navControl')}</a>
            <a href="#lp-pilot">{t('navPilot')}</a>
          </nav>
          <div className="lp-nav-end">
            <div className="lp-lang" role="group" aria-label={t('language')}>
              {LANGS.map((item) => (
                <button key={item.id} type="button" lang={item.htmlLang} aria-pressed={item.id === lang} onClick={() => setLang(item.id)}>{item.label}</button>
              ))}
            </div>
            <button type="button" className="lp-btn lp-btn--quiet" onClick={onSignIn}>{t('signIn')}</button>
          </div>
        </div>
      </header>

      <main>
        <section className="lp-hero" id="home">
          <div className="container lp-hero-inner">
            <p className="lp-kicker">{t('kicker')}</p>
            <h1>{t('h1').split('|').map((line, i) => <span key={i}>{line}</span>)}</h1>
            <p className="lead">{t('lead')}</p>
            <div className="lp-actions">
              <a className="lp-btn lp-btn--primary" href={mail}>{t('apply')}</a>
              <button type="button" className="lp-btn lp-btn--secondary" onClick={onSignIn}>{t('signIn')}</button>
            </div>
            <p className="lp-terms">{t('terms')}</p>
          </div>
          <div className="container lp-stage">
            <Shot src={shots.room} alt={t('roomAlt')} w={2560} h={1552} priority className="hero" />
          </div>
        </section>

        <section className="lp-work" id="lp-work">
          <div className="container">
            <div className="lp-head">
              <h2>{t('workTitle')}</h2>
              <p className="lead">{t('workLead')}</p>
            </div>
            <div className="lp-work-grid">
              <ol className="lp-steps">
                <li><h3>{t('step1')}</h3><p>{t('step1d')}</p></li>
                <li><h3>{t('step2')}</h3><p>{t('step2d')}</p></li>
                <li><h3>{t('step3')}</h3><p>{t('step3d')}</p></li>
              </ol>
              <figure className="lp-demo" aria-label={t('demoLabel')}>
                <ol className="lp-talk">
                  <li className="is-you"><span className="lp-who">{t('demoYou')}</span><p>{t('demo1')}</p></li>
                  <li className="is-agent"><span className="lp-who">{t('demoAgent')} <em>{t('tagTask')}</em></span><p>{t('demo2')}</p></li>
                  <li><span className="lp-who">{t('demoA')} <em className="is-done">{t('tagReport')}</em></span><p>{t('demo3')}</p></li>
                  <li><span className="lp-who">{t('demoB')} <em>{t('tagWorking')}</em></span><p>{t('demo4')}</p></li>
                </ol>
                <figcaption>{t('demoLabel')}</figcaption>
              </figure>
            </div>
          </div>
        </section>

        <section className="lp-proof">
          <div className="container">
            <div className="lp-head lp-head--split">
              <h2>{t('proofTitle')}</h2>
              <p className="lead">{t('proofLead')}</p>
            </div>
            <Shot src={shots.task} alt={t('taskAlt')} w={2340} h={1330} className="task" />
          </div>
        </section>

        <section className="lp-where" id="lp-where">
          <div className="container">
            <div className="lp-head">
              <h2>{t('whereTitle')}</h2>
              <p className="lead">{t('whereLead')}</p>
            </div>
            <ul className="lp-cards">
              <li className="is-wide"><h3>{t('w1')}</h3><p>{t('w1d')}</p></li>
              <li><h3>{t('w2')}</h3><p>{t('w2d')}</p></li>
              <li><h3>{t('w3')}</h3><p>{t('w3d')}</p></li>
              <li className="is-wide"><h3>{t('w4')}</h3><p>{t('w4d')}</p></li>
            </ul>
          </div>
        </section>

        <section className="lp-cal">
          <div className="container">
            <div className="lp-cal-head">
              <div className="lp-cal-text">
                <h2>{t('calTitle')}</h2>
                <p className="lead">{t('calLead')}</p>
              </div>
              <dl className="lp-times">
                <div><dt>{t('cal1t')}</dt><dd>{t('cal1')}</dd></div>
                <div><dt>{t('cal2t')}</dt><dd>{t('cal2')}</dd></div>
                <div><dt>{t('cal3t')}</dt><dd>{t('cal3')}</dd></div>
              </dl>
            </div>
            <Shot src={shots.calendar} alt={t('calAlt')} w={2880} h={1170} className="calendar" />
            <p className="lp-note lp-cal-note">{t('calNote')}</p>
          </div>
        </section>

        <section className="lp-control" id="lp-control">
          <div className="container">
            <p className="lp-statement">{t('controlTitle')}</p>
            <p className="lead">{t('controlLead')}</p>
            <dl className="lp-modes">
              <div><dt>{t('m1')}</dt><dd>{t('m1d')}</dd></div>
              <div><dt>{t('m2')}</dt><dd>{t('m2d')}</dd></div>
              <div><dt>{t('m3')}</dt><dd>{t('m3d')}</dd></div>
            </dl>
            <p className="lp-note">{t('controlNote')}</p>
          </div>
        </section>

        <section className="lp-pilot" id="lp-pilot">
          <div className="container lp-pilot-grid">
            <div className="lp-pilot-text">
              <h2>{t('pilotTitle')}</h2>
              <p className="lead">{t('pilotLead')}</p>
              <ol className="lp-offer">
                <li>{t('pilot1')}</li>
                <li>{t('pilot2')}</li>
                <li>{t('pilot3')}</li>
                <li>{t('pilot4')}</li>
              </ol>
              <p className="lp-note">{t('pilotFit')}</p>
              <div className="lp-actions">
                <a className="lp-btn lp-btn--primary" href={mail}>{t('apply')}</a>
              </div>
              <p className="lp-note">{t('pilotMail', { mail: PILOT_MAIL })}</p>
            </div>
            <figure className="lp-phone">
              <Shot src={shots.phone} alt={t('phoneAlt')} w={780} h={1688} className="phone" />
              <figcaption>{t('phoneCap')}</figcaption>
            </figure>
          </div>
        </section>

        <section className="lp-qa" id="lp-qa">
          <div className="container lp-qa-grid">
            <h2>{t('qaTitle')}</h2>
            <dl className="lp-rows">
              <div><dt>{t('q1')}</dt><dd>{t('a1')}</dd></div>
              <div><dt>{t('q2')}</dt><dd>{t('a2')}</dd></div>
              <div><dt>{t('q3')}</dt><dd>{t('a3')}</dd></div>
              <div><dt>{t('q4')}</dt><dd>{t('a4')}</dd></div>
              <div><dt>{t('q5')}</dt><dd>{t('a5')}</dd></div>
            </dl>
          </div>
        </section>

        <section className="lp-end">
          <div className="container">
            <h2>{t('endTitle')}</h2>
            <div className="lp-actions">
              <a className="lp-btn lp-btn--primary" href={mail}>{t('apply')}</a>
              <button type="button" className="lp-btn lp-btn--secondary" onClick={onSignIn}>{t('signIn')}</button>
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-foot">
        <div className="container lp-foot-row">
          <a className="lp-brand" href="#home" aria-label={t('home')}>
            <Mark size={24} />
            <b className="lp-wordmark">Super Agent</b>
          </a>
          <span className="lp-site">{SITE}</span>
          <a href="https://innopro.co.nz">{t('by')}</a>
          <small>{t('legal')}</small>
        </div>
      </footer>
    </div>
  );
}
