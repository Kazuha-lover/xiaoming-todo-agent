// 验收脚本：按 README 的验收对话逐条调用 /api/chat，检查回复和落库结果。
// 用法：npm run accept
//
// 脚本会在临时目录里另起一个服务（默认随机端口、离线规则模式），
// 因此不会动到仓库里的 data/tasks.json，也不需要 DEEPSEEK_API_KEY。

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dirname, "..");
const port = Number(process.env.PORT || 3210);
const base = `http://127.0.0.1:${port}`;

const steps = [
  { say: "帮我记一下买牛奶", expect: ["买牛奶"] },
  { say: "再记一条取快递", expect: ["取快递"] },
  { say: "我有哪些任务？", expect: ["买牛奶", "取快递", "⬜"] },
  { say: "牛奶买好了", expect: ["买牛奶", "完成"] },
  { say: "取快递这条删掉吧", expect: ["取快递", "删除"] },
  { say: "再给我看看清单", expect: ["买牛奶", "✅"] },
];

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

async function waitForServer(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${base}/api/tasks`);
      if (response.ok) return;
    } catch {
      // 服务还没起来，继续等。
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  fail(`服务在 ${timeoutMs}ms 内没有就绪（${base}）`);
}

async function main() {
  const workdir = await mkdtemp(join(tmpdir(), "xiaoming-accept-"));
  const server = spawn(process.execPath, [join(projectRoot, "server", "index.ts")], {
    cwd: workdir,
    env: { ...process.env, PORT: String(port), AGENT_MODE: "offline" },
    stdio: ["ignore", "ignore", "inherit"],
  });

  const cleanup = async () => {
    // Windows 上进程退出前目录仍被占用，先等它退出再删临时目录。
    if (server.exitCode === null) {
      await new Promise((done) => {
        const timer = setTimeout(done, 3000);
        server.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        server.kill();
      });
    }
    await rm(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
      () => {},
    );
  };
  process.on("SIGINT", async () => {
    await cleanup();
    process.exit(130);
  });

  try {
    await waitForServer();
    const messages = [];
    for (const [index, step] of steps.entries()) {
      messages.push({ role: "user", content: step.say });
      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages }),
      });
      if (!response.ok) fail(`第 ${index + 1} 轮请求失败：HTTP ${response.status}`);
      const body = await response.json();
      const reply = String(body.reply ?? "");
      messages.push({ role: "assistant", content: reply });

      for (const fragment of step.expect) {
        if (!reply.includes(fragment)) {
          fail(`第 ${index + 1} 轮「${step.say}」的回复缺少「${fragment}」：\n${reply}`);
        }
      }
      console.log(`✔ 第 ${index + 1} 轮「${step.say}」`);
      console.log(
        reply
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n"),
      );
    }

    const tasks = await (await fetch(`${base}/api/tasks`)).json();
    if (tasks.length !== 1 || tasks[0].title !== "买牛奶" || tasks[0].done !== true) {
      fail(`最终清单不符合预期：${JSON.stringify(tasks)}`);
    }
    console.log("\n✔ 最终清单只有已完成的「买牛奶」");
    console.log("\n验收通过 🎉");
  } finally {
    await cleanup();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
