import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_TOOLS, BuiltinWorkspaceServer, uriToLocalPath } from '../lib/builtin-workspace.mjs';
import { McpManager } from '../lib/mcp-client.mjs';

test('uriToLocalPath 正确转换 file URI 与本地路径', () => {
  const local = uriToLocalPath('file:///G:/Gemini');
  assert.match(local, /^G:\\Gemini$/i);
  assert.equal(uriToLocalPath(''), '');
});

test('Node 原生文件工具支持 glob、grep、inspect、replace 与边界校验', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'a.txt'), 'hello');
  await writeFile(join(dir, 'src', 'b.txt'), 'world');
  const ws = new BuiltinWorkspaceServer({ roots: [dir] });
  t.after(() => ws.close());

  const glob = await ws.callTool('glob', { pattern: ['**/*.txt'] });
  assert.match(glob.content[0].text, /src[\\/]a\.txt/);
  const grep = await ws.callTool('grep', { pattern: 'hello', path: 'src' });
  assert.match(grep.content[0].text, /src[\\/]a\.txt/);
  const inspected = await ws.callTool('inspect_local_file', { file_path: 'src/a.txt' });
  assert.match(inspected.content[0].text, /1\thello/);
  const batch = await ws.callTool('inspect_local_file', { files: [{ path: 'src/a.txt', offset: 2 }, { path: 'src/b.txt' }] });
  assert.match(batch.content[0].text, /src[\\/]b\.txt/);
  const replaced = await ws.callTool('replace', { path: '.', pattern: 'hello', replacement: 'hi', dry_run: true });
  assert.match(replaced.content[0].text, /替换数: 1/);
  await assert.rejects(ws.callTool('glob', { pattern: ['**/*'], path: '../outside' }), /路径不存在|超出授权工作区边界/);
  await assert.rejects(ws.callTool('grep', { pattern: 'x', path: '../outside' }), /路径不存在|超出授权工作区边界/);
  await assert.rejects(ws.callTool('inspect_local_file', { file_path: 'src/a.txt', files: [{ path: 'src/b.txt' }] }), /必须且只能提供/);
  await assert.rejects(ws.callTool('inspect_local_file', {}), /必须且只能提供/);
  await assert.rejects(ws.callTool('inspect_local_file', { files: [{ path: '../outside' }] }), /路径不存在|超出授权工作区边界/);
  await assert.rejects(ws.callTool('replace', { path: '../outside', pattern: 'x', replacement: 'y' }), /路径不存在|超出授权工作区边界/);
  ws.setRoots([join(dir, 'src')]);
  for (const [name, pattern] of [['glob', ['**/*']], ['grep', 'hello']]) {
    assert.match((await ws.callTool(name, { pattern })).content[0].text, /a\.txt/);
    await assert.rejects(ws.callTool(name, { pattern, path: dir }), /超出授权工作区边界/);
  }
  await assert.rejects(ws.callTool('inspect_local_file', { files: [{ path: 'a.txt' }, { path: join(dir, 'outside') }] }), /不存在|超出授权工作区边界/);
  await assert.rejects(ws.callTool('replace', { path: dir, pattern: 'x', replacement: 'y' }), /超出授权工作区边界/);
  await assert.rejects(ws.callTool('inspect_local_file', { files: Array.from({ length: 33 }, () => ({ path: 'a.txt' })) }), /32/);
  const literal = await ws.callTool('replace', { path: 'a.txt', pattern: 'h.llo', replacement: 'literal', literal: true, dry_run: true });
  assert.match(literal.content[0].text, /替换数: 0/);
  const regex = await ws.callTool('replace', { path: 'a.txt', pattern: '(h)(ello)', replacement: '$2-$1', max_replacements: 1 });
  assert.match(regex.content[0].text, /替换数: 1/);
  assert.equal(await readFile(join(dir, 'src', 'a.txt'), 'utf8'), 'ello-h');
  await assert.rejects(ws.callTool('replace', { path: 'a.txt', pattern: '.', replacement: 'x', max_replacements: 1 }), /超过 max_replacements/);
  await writeFile(join(dir, 'src', 'utf16.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('alpha\r\nbeta', 'utf16le')]));
  assert.match((await ws.callTool('inspect_local_file', { file_path: 'utf16.txt' })).content[0].text, /2\tbeta/);
  await writeFile(join(dir, 'src', 'sample.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const image = await ws.callTool('inspect_local_file', { file_path: 'sample.png' });
  assert.deepEqual(image.content[1], { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
  const hex = await ws.callTool('inspect_local_file', { file_path: 'sample.png', view: 'hex', limit: 8 });
  assert.match(hex.content[0].text, /89 50 4e 47/);
  await assert.rejects(ws.callTool('replace', { path: '../outside', pattern: 'x', replacement: 'y' }), /路径不存在|超出授权工作区边界/);
  const manager = new McpManager({ builtinServer: ws });
  const multimodal = await manager.callTool('workspace__inspect_local_file', { file_path: 'a.txt' });
  assert.deepEqual(multimodal.content[1], inspected.content[1]);
  await manager.dispose();
});

test('内置工具 destructiveHint 标注符合读写属性', () => {
  const readOnly = ['list_files', 'glob', 'grep', 'inspect_local_file', 'git_status', 'git_diff', 'git_log'];
  for (const name of readOnly) {
    const tool = BUILTIN_TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.annotations.readOnlyHint, true, name);
    assert.equal(tool.annotations.destructiveHint, false, name);
  }
  for (const name of ['edit_file', 'write_file', 'move_file', 'replace']) {
    const tool = BUILTIN_TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    assert.equal(tool.annotations.destructiveHint, false, name);
  }
    for (const name of ['delete_file', 'run_command', 'command_kill', 'gb_delegate']) {
    const tool = BUILTIN_TOOLS.find((entry) => entry.name === name);
    assert.equal(tool.annotations.readOnlyHint, false, name);
    assert.equal(tool.annotations.destructiveHint, true, name);
  }
});

test('内置工作区支持 list_files、inspect_local_file、edit_file 与路径逃逸拦截', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-'));
  try {
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(dir, 'src', 'app.js'), 'const greeting = "hello";\nconsole.log(greeting);\n', 'utf8');
    await writeFile(join(dir, 'node_modules', 'pkg', 'skip.js'), 'const greeting = "skip";\n', 'utf8');

    const ws = new BuiltinWorkspaceServer({ roots: [dir] });

    const listed = await ws.callTool('list_files', {});
    assert.match(listed.content[0].text, /src\/app\.js/);
    assert.doesNotMatch(listed.content[0].text, /node_modules/);

    assert.match((await ws.callTool('inspect_local_file', { file_path: 'src/app.js' })).content[0].text, /hello/);

    // 修订号不匹配时应拒绝写入
    await assert.rejects(
      ws.callTool('edit_file', { path: 'src/app.js', old_text: 'hello', new_text: 'world', expected_revision: '0000000000000000' }),
      /修订号不匹配/
    );

    // 正确修订号写入成功并返回 Diff
    const rev = createHash('sha256').update(await readFile(join(dir, 'src', 'app.js'), 'utf8')).digest('hex').slice(0, 16);
    const edited = await ws.callTool('edit_file', { path: 'src/app.js', old_text: 'hello', new_text: 'world', expected_revision: rev });
    assert.match(edited.content[0].text, /-const greeting = "hello";/);
    assert.match(edited.content[0].text, /\+const greeting = "world";/);

    // 新建文件
    const created = await ws.callTool('write_file', { path: 'nested/note.txt', content: 'abc\n' });
    assert.match(created.content[0].text, /已创建 nested\/note\.txt/);

    // 路径逃逸拦截
    await assert.rejects(ws.callTool('inspect_local_file', { file_path: '../outside.txt' }), /路径不存在|超出授权工作区边界/);
    await assert.rejects(ws.callTool('write_file', { path: '../escape-test.txt', content: 'no' }), /超出授权工作区边界/);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('run_command 将完整输出落盘、返回摘要并拦截高危命令', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-cmd-'));
  const logs = join(dir, 'logs');
  try {
    const ws = new BuiltinWorkspaceServer({ roots: [dir], allowRunCommand: true, commandLogDir: logs });
    const res = await ws.callTool('run_command', { command: "1..1800 | ForEach-Object { 'line-' + $_ }" });
    assert.equal(res.isError, false);
    const summary = JSON.parse(res.content[0].text);
    assert.equal(summary.status, 'exited');
    assert.equal(summary.exit_code, 0);
    assert.equal(summary.cwd, dir);
    assert.match(summary.output_summary, /line-1/);
    assert.match(await readFile(summary.log_path, 'utf8'), /line-1800/);
    for (const command of ['Remove-Item -Recurse -Force C:\\', 'del /s /q C:\\', 'rd /s /q C:\\', 'format C:', 'diskpart', 'shutdown /s', 'bcdedit /delete', 'reg delete HKLM\\X', 'rm -rf /', 'rm -rf ~']) {
      await assert.rejects(ws.callTool('run_command', { command }), /已拦截/);
    }
    const large = await ws.callTool('run_command', { command: "1..2000 | ForEach-Object { '0123456789' }" });
    assert.match(large.content[0].text, /command_output 分页读取/);
    await assert.rejects(ws.callTool('run_command', { command: 'Write-Output 1', cwd: '..' }), /超出授权工作区边界|路径不存在/);
    const controller = new AbortController();
    const aborted = ws.callTool('run_command', { command: 'Start-Sleep -Seconds 10' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(aborted, /已取消/);

    ws.setAllowRunCommand(false);
    assert.equal(ws.listTools().some(t => ['run_command', 'command_output', 'command_input', 'command_kill'].includes(t.name)), false);
    for (const name of ['run_command', 'command_output', 'command_input', 'command_kill']) {
      await assert.rejects(ws.callTool(name, { command: 'Write-Output 1', job_id: 'x', input: 'x' }), /已禁止/);
    }
    await ws.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('后台命令支持 stdin、分页输出、终止进程树和 close 清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-job-'));
  const script = join(dir, 'stdin.mjs');
  await writeFile(script, "process.stdin.on('data', chunk => process.stdout.write('received:' + chunk));\n");
  const ws = new BuiltinWorkspaceServer({ roots: [dir], commandLogDir: join(dir, 'logs') });
  try {
    const started = JSON.parse((await ws.callTool('run_command', { command: `node "${script}"`, background: true })).content[0].text);
    assert.equal(started.status, 'running');
    await ws.callTool('command_input', { job_id: started.job_id, input: 'hello', close_stdin: true });
    const output = JSON.parse((await ws.callTool('command_output', { job_id: started.job_id, wait_ms: 5000, tail_lines: 100 })).content[0].text);
    assert.equal(output.status, 'exited');
    assert.match(output.output, /received:hello/);
    const incremental = JSON.parse((await ws.callTool('command_output', { job_id: started.job_id, offset: 0, wait_ms: 0 })).content[0].text);
    assert.ok(incremental.next_offset > 0);
    assert.ok(JSON.parse((await ws.callTool('command_output', {})).content[0].text).some(item => item.job_id === started.job_id));

    const killed = JSON.parse((await ws.callTool('run_command', { command: 'Start-Sleep -Seconds 20', background: true })).content[0].text);
    await ws.callTool('command_kill', { job_id: killed.job_id });
    assert.equal(JSON.parse((await ws.callTool('command_output', { job_id: killed.job_id, wait_ms: 0 })).content[0].text).status, 'killed');

    const closing = JSON.parse((await ws.callTool('run_command', { command: 'Start-Sleep -Seconds 20', background: true })).content[0].text);
    await ws.close();
    assert.notEqual(ws.commandJobs.get(closing.job_id).child.exitCode, null);
  } finally {
    await ws.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ast_grep 搜索、干跑预览、实际改写与工作区边界', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-ast-'));
  const outside = await mkdtemp(join(tmpdir(), 'gb-ws-ast-out-'));
  try {
    const source = join(dir, 'sample.js');
    await writeFile(source, 'console.log("hello");\nconsole.log("world");\n');
    const ws = new BuiltinWorkspaceServer({ roots: [dir] });
    assert.match(await ws._resolveAstGrepPath(), /bin[\\/]ast-grep\.exe$/);
    const searchResult = await ws.callTool('ast_grep', { pattern: 'console.log($$$ARGS)', lang: 'javascript' });
    assert.equal(searchResult.isError, undefined, searchResult.content[0].text);
    const search = JSON.parse(searchResult.content[0].text);
    assert.equal(search.count, 2);
    const preview = JSON.parse((await ws.callTool('ast_grep', { pattern: 'console.log($$$ARGS)', rewrite: 'logger.info($$$ARGS)', lang: 'javascript' })).content[0].text);
    assert.equal(preview.mode, 'preview');
    assert.match(await readFile(source, 'utf8'), /console\.log/);
    const applied = await ws.callTool('ast_grep', { pattern: 'console.log($$$ARGS)', rewrite: 'logger.info($$$ARGS)', apply: true, lang: 'javascript' });
    assert.equal(applied.isError, false);
    assert.match(await readFile(source, 'utf8'), /logger\.info/);
    await assert.rejects(ws.callTool('ast_grep', { pattern: 'console.log($$$ARGS)', path: outside }), /超出授权工作区边界/);
    await ws.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('ast_grep 未安装时给出中文安装提示', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-ast-missing-'));
  const saved = Object.fromEntries(['PATH', 'Path', 'APPDATA', 'npm_config_prefix', 'NVM_HOME'].map(key => [key, process.env[key]]));
  try {
    process.env.PATH = '';
    process.env.Path = '';
    process.env.APPDATA = join(dir, 'no-appdata');
    process.env.npm_config_prefix = join(dir, 'none');
    process.env.NVM_HOME = join(dir, 'none');
    const ws = new BuiltinWorkspaceServer({ roots: [dir], astGrepPath: join(dir, 'missing.exe') });
    await assert.rejects(ws.callTool('ast_grep', { pattern: 'x' }), /未找到 ast-grep/);
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  }
});

test('内置工作区注册 18 个工具并支持批量 edit_file、move_file、delete_file 与 git_log', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-extra-'));
  try {
    await mkdir(join(dir, 'src', 'sub'), { recursive: true });
    await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true });
    await writeFile(join(dir, 'src', 'alpha.test.mjs'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8');
    await writeFile(join(dir, 'src', 'sub', 'config.json'), '{}\n', 'utf8');
    await writeFile(join(dir, 'node_modules', 'dep', 'ignored.test.mjs'), 'x\n', 'utf8');

    const ws = new BuiltinWorkspaceServer({ roots: [dir] });
    assert.equal(ws.listTools().length, 18);

    assert.deepEqual(ws.listTools().map(tool => tool.name).filter(name => ['find_files', 'search_text', 'read_file', 'read_image'].includes(name)), []);
    assert.ok(ws.listTools().some(tool => tool.name === 'edit_file'));
    assert.ok(ws.listTools().some(tool => tool.name === 'replace'));

    // edit_file 批量 edits：某一项失败时原子回滚不写盘
    await assert.rejects(
      ws.callTool('edit_file', {
        path: 'src/alpha.test.mjs',
        edits: [
          { old_text: 'const a = 1;', new_text: 'const a = 10;' },
          { old_text: 'NOT_EXIST', new_text: 'x' },
        ],
      }),
      /第 2 项\s*未在文件中找到/,
    );
    assert.match(await readFile(join(dir, 'src', 'alpha.test.mjs'), 'utf8'), /const a = 1;/);

    // edit_file 批量 edits：全部命中原子写入
    const multiEdited = await ws.callTool('edit_file', {
      path: 'src/alpha.test.mjs',
      edits: [
        { old_text: 'const a = 1;', new_text: 'const a = 10;' },
        { old_text: 'const c = 3;', new_text: 'const c = 30;' },
      ],
    });
    assert.match(multiEdited.content[0].text, /替换 2 处/);
    const afterText = await readFile(join(dir, 'src', 'alpha.test.mjs'), 'utf8');
    assert.match(afterText, /const a = 10;/);
    assert.match(afterText, /const c = 30;/);

    // move_file：移动、拒绝覆盖、允许覆盖与越界/根目录拦截
    const moved = await ws.callTool('move_file', { from_path: 'src/alpha.test.mjs', to_path: 'moved/beta.test.mjs' });
    assert.match(moved.content[0].text, /src\/alpha\.test\.mjs -> moved\/beta\.test\.mjs/);
    await writeFile(join(dir, 'moved', 'other.txt'), 'keep', 'utf8');
    await assert.rejects(
      ws.callTool('move_file', { from_path: 'moved/beta.test.mjs', to_path: 'moved/other.txt' }),
      /目标路径已存在/,
    );
    await ws.callTool('move_file', { from_path: 'moved/beta.test.mjs', to_path: 'moved/other.txt', overwrite: true });
    await assert.rejects(ws.callTool('move_file', { from_path: '.', to_path: 'moved/root' }), /禁止移动工作区根目录/);
    await assert.rejects(ws.callTool('move_file', { from_path: 'moved/other.txt', to_path: '../escape.txt' }), /超出授权工作区边界/);

    // delete_file：删文件、目录保护、递归删目录与根目录拦截
    await assert.rejects(ws.callTool('delete_file', { path: '.' }), /禁止删除工作区根目录/);
    await assert.rejects(ws.callTool('delete_file', { path: 'moved' }), /recursive=true/);
    const delFile = await ws.callTool('delete_file', { path: 'moved/other.txt' });
    assert.match(delFile.content[0].text, /已删除文件/);
    const delDir = await ws.callTool('delete_file', { path: 'moved', recursive: true });
    assert.match(delDir.content[0].text, /已删除目录/);

    // git_log：空临时仓库返回明确错误；测试不创建提交
    spawnSync('git', ['init'], { cwd: dir, windowsHide: true });
    const logRes = await ws.callTool('git_log', { limit: 5, stat: true });
    assert.equal(logRes.isError, true);
    assert.match(logRes.content[0].text, /commit/i);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('gb_delegate 直连本机 CLI、管理后台作业并遵循权限开关', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ws-delegate-'));
  const outside = await mkdtemp(join(tmpdir(), 'gb-ws-delegate-out-'));
  const log = join(dir, 'calls.jsonl');
  const script = join(dir, 'mock-cli.mjs');
  await writeFile(script, `
import { appendFileSync } from 'node:fs';
let input=''; for await (const chunk of process.stdin) input+=chunk;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({args:process.argv.slice(2),input})+'\\n');
if(input==='HANG') setInterval(()=>{},1000);
process.stdout.write(input);`);
  t.after(async()=>{ await rm(dir,{recursive:true,force:true}); await rm(outside,{recursive:true,force:true}); });
  const paths=Object.fromEntries(['agy','codex','claude','dsh','grok'].map(target=>[target,script]));
  const ws=new BuiltinWorkspaceServer({roots:[dir],aiCliPaths:paths,commandLogDir:join(dir,'logs')});
  for(const target of ['agy','codex','claude','dsh','grok']) {
    const result=await ws.callTool('gb_delegate',{target,prompt:'hello'});
    assert.equal(result.isError,false,target);
    assert.match(result.content[0].text,/hello/);
  }
  await ws.callTool('gb_delegate',{action:'continue',target:'codex',prompt:'resume-hello'});
  const recorded=(await readFile(log,'utf8')).trim().split(/\r?\n/).map(line=>JSON.parse(line));
  const codexSend=recorded.find(entry=>entry.args[0]==='exec'&&entry.args[1]!=='resume');
  const codexResume=recorded.find(entry=>entry.args[0]==='exec'&&entry.args[1]==='resume');
  assert.ok(codexSend.args.includes('--skip-git-repo-check'));
  assert.ok(codexSend.args.includes('--sandbox'));
  assert.ok(codexResume.args.includes('--skip-git-repo-check'));
  assert.ok(!codexResume.args.includes('--sandbox'));
  const bg=JSON.parse((await ws.callTool('gb_delegate',{target:'codex',prompt:'HANG',wait:false})).content[0].text);
  assert.match(bg.job_id,/^gb-codex-/);
  await new Promise(r=>setTimeout(r,100));
  for(const action of ['status','observe','result']) assert.equal((await ws.callTool('gb_delegate',{action,job_id:bg.job_id})).isError,undefined);
  await ws.callTool('gb_delegate',{action:'cancel',job_id:bg.job_id});
  await assert.rejects(ws.callTool('gb_delegate',{target:'agy',prompt:'x',cwd:outside}),/超出授权工作区边界/);
  ws.setAllowRunCommand(false);
  await assert.rejects(ws.callTool('gb_delegate',{target:'agy',prompt:'x'}),/已禁止/);
  await ws.close();
});
