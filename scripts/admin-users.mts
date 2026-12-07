// 管理者による利用者・部署の登録（Secret Key を使用。サーバー/管理者の端末でのみ実行）
//
//   初期パスワードは標準入力から渡す（コマンド引数・画面・ログに残さない）:
//     printf '%s' "$INITIAL_PASSWORD" | npm run admin:users -- add --email a@example.com --department hr [--role admin] [--slack U0123ABCD]
//   Slack のみの利用者:
//     npm run admin:users -- add-slack --slack U0123ABCD --department it
//   部署・権限の変更 / Slack の紐付け / 一覧:
//     npm run admin:users -- set --email a@example.com --department sales [--role member]
//     npm run admin:users -- set --slack U0123ABCD --department sales
//     npm run admin:users -- link-slack --email a@example.com --slack U0123ABCD
//     npm run admin:users -- list
import { parseArgs } from "node:util";
import { addSlackUser, addWebUser, AdminUserError, linkSlack, listProfiles, setDepartment, type Role } from "../src/lib/admin/users";
import { DEPARTMENTS } from "../src/lib/departments";
import { supabaseAdmin } from "../src/lib/supabase/admin";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    email: { type: "string" },
    department: { type: "string" },
    role: { type: "string" },
    slack: { type: "string" },
    name: { type: "string" },
  },
});

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new AdminUserError("初期パスワードは標準入力から渡してください（例: printf '%s' \"$PW\" | ...）");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

const deptHelp = DEPARTMENTS.map((d) => `${d.code}=${d.name}`).join(" ");

try {
  const admin = supabaseAdmin();
  switch (command) {
    case "add": {
      if (!values.email || !values.department) throw new AdminUserError(`--email と --department が必要です（${deptHelp}）`);
      const r = await addWebUser(admin, {
        email: values.email,
        password: await readStdin(),
        department: values.department,
        role: values.role as Role | undefined,
        displayName: values.name,
        slackUserId: values.slack,
      });
      console.log(`✓ 登録しました（profile=${r.profileId}、部署=${values.department}）。初期パスワードは別経路で本人に伝えてください`);
      break;
    }
    case "add-slack": {
      if (!values.slack || !values.department) throw new AdminUserError(`--slack と --department が必要です（${deptHelp}）`);
      const r = await addSlackUser(admin, { slackUserId: values.slack, department: values.department, role: values.role as Role | undefined, displayName: values.name });
      console.log(`✓ Slack 利用者を登録しました（profile=${r.profileId}、部署=${values.department}）`);
      break;
    }
    case "set":
      await setDepartment(admin, { email: values.email, slackUserId: values.slack }, { department: values.department, role: values.role as Role | undefined });
      console.log("✓ 更新しました");
      break;
    case "link-slack":
      if (!values.email || !values.slack) throw new AdminUserError("--email と --slack が必要です");
      await linkSlack(admin, values.email, values.slack);
      console.log("✓ Slack ユーザー ID を紐付けました");
      break;
    case "list":
      for (const p of await listProfiles(admin)) {
        console.log(`${p.departmentCode.padEnd(15)} ${p.role.padEnd(7)} ${p.email ?? "-"}  slack=${p.slackUserId ?? "-"}`);
      }
      break;
    default:
      console.error("使い方: add | add-slack | set | link-slack | list（scripts/admin-users.mts の先頭を参照）");
      process.exit(1);
  }
} catch (e) {
  console.error(`✗ ${e instanceof AdminUserError ? e.message : `想定外のエラー: ${(e as Error).message}`}`);
  process.exit(1);
}
