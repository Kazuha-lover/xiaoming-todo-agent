import { join } from "node:path";
import { createAgent } from "./agent.ts";
import { createApp } from "./app.ts";
import { createJsonTaskStore } from "./task-store.ts";

// 任务持久化到 data/tasks.json（模板提供的实现）。
const tasks = createJsonTaskStore(join("data", "tasks.json"));
// 智能体既能用模型，也能在没有密钥时用规则解析，两者共用同一套任务工具。
const reply = createAgent(tasks);

const app = createApp({ reply, tasks });
const port = Number(process.env.PORT || 3000);

app.listen(port, "127.0.0.1", () => {
  const mode =
    process.env.AGENT_MODE ??
    (process.env.DEEPSEEK_API_KEY ? "auto（模型）" : "auto（无密钥，规则解析）");
  console.log(`小明智能体已启动：http://127.0.0.1:${port}`);
  console.log(`当前模式：${mode}`);
});
