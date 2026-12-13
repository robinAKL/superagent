import { useState } from 'react';
import { useT, type Dict } from '../i18n';

/** Link on Linux has no installer file to click: it is installed and set up with two commands in a terminal. */
export function linuxInstallCommands(origin: string): [string, string] {
  return [`curl -fsSL ${origin}/download/link/install.sh | bash`, `superagent-link setup --server ${origin}`];
}

const copy = {
  en: {
    title: 'Install on Linux (Ubuntu / Debian)',
    lead: 'Link on Linux has no installer file. Open a terminal on that computer and run these two commands, one after the other.',
    step1: '1. Install (asks for the sudo password to add system packages)',
    step2: '2. Pair this computer and choose the work folder (on a desktop you can click the SuperAgent Link icon in the top bar instead)',
    copy: 'Copy', copied: 'Copied',
    note: 'Install and sign in to a local client first (Claude Code or Codex). Link gives the employee a screen of its own, so it keeps working after a remote desktop is closed. To see that screen, use the tray icon\'s menu or run: superagent-link view',
  },
  zh: {
    title: 'Linux（Ubuntu / Debian）安装',
    lead: 'Linux 版没有安装包文件。在那台电脑上打开终端，依次运行下面两条命令。',
    step1: '1. 安装（会要求输入 sudo 密码来安装系统软件包）',
    step2: '2. 配对这台电脑并选择工作文件夹（有桌面的 Ubuntu 也可以点右上角的 SuperAgent Link 图标来做）',
    copy: '复制', copied: '已复制',
    note: '请先安装并登录一个本地客户端（Claude Code 或 Codex）。Link 会给数字员工一块自己的屏幕，远程桌面关掉后照常工作。想看这块屏幕，点托盘图标的「看员工的屏幕」，或运行：superagent-link view',
  },
} satisfies Dict<string>;

export function LinkLinuxInstall({ open = false }: { open?: boolean }) {
  const t = useT(copy);
  const [copied, setCopied] = useState<number | null>(null);
  const commands = linuxInstallCommands(typeof window === 'undefined' ? 'https://superagent4u.com' : window.location.origin);
  const steps = [t('step1'), t('step2')];
  return (
    <details className="link-linux" data-link-linux open={open}>
      <summary>{t('title')}</summary>
      <p className="helper">{t('lead')}</p>
      {commands.map((command, index) => (
        <div key={command} className="link-linux-step">
          <span className="helper">{steps[index]}</span>
          <div className="link-linux-command">
            <code data-link-linux-command>{command}</code>
            <button type="button" className="btn" onClick={() => {
              void navigator.clipboard?.writeText(command).then(() => {
                setCopied(index);
                window.setTimeout(() => setCopied((now) => (now === index ? null : now)), 2000);
              }).catch(() => {});
            }}>{copied === index ? t('copied') : t('copy')}</button>
          </div>
        </div>
      ))}
      <p className="helper">{t('note')}</p>
    </details>
  );
}
