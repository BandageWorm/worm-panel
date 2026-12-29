const fs = require('fs');
const path = require('path');

const NOTES_DIR = path.join(__dirname, '..', '..', 'data', 'notes');

function ensureDir() {
  if (!fs.existsSync(NOTES_DIR)) {
    fs.mkdirSync(NOTES_DIR, { recursive: true });
  }
}

function sanitizeName(name) {
  // Remove path traversal chars, ensure .md extension
  let safe = name.replace(/\.\.\/|\.\.\\|\/|\\/g, '');
  if (!safe.endsWith('.md')) safe += '.md';
  return safe;
}

function resolvePath(name) {
  const safe = sanitizeName(name);
  const base = path.resolve(NOTES_DIR);
  const filePath = path.resolve(NOTES_DIR, safe);
  // Double-check we're still inside NOTES_DIR（带分隔符比较，避免同前缀目录越界）
  if (filePath === base || !filePath.startsWith(base + path.sep)) {
    throw new Error('非法的文件名');
  }
  return filePath;
}

function list() {
  ensureDir();
  const files = fs.readdirSync(NOTES_DIR)
    .filter(f => f.endsWith('.md'))
    .map(f => {
      const stat = fs.statSync(path.join(NOTES_DIR, f));
      return { name: f, updatedAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return files;
}

function get(name) {
  const filePath = resolvePath(name);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function create({ name, content }) {
  ensureDir();
  const filePath = resolvePath(name);
  if (fs.existsSync(filePath)) {
    throw new Error('笔记已存在');
  }
  fs.writeFileSync(filePath, content || '', 'utf8');
  return { name: path.basename(filePath) };
}

function update(name, content) {
  const filePath = resolvePath(name);
  if (!fs.existsSync(filePath)) {
    throw new Error('笔记不存在');
  }
  fs.writeFileSync(filePath, content, 'utf8');
  return { name: path.basename(filePath) };
}

function validateName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('笔记名称不能为空');
  }
  if (/\.\.|\/|\\/.test(name)) {
    throw new Error('非法的文件名');
  }
}

function ensureMd(name) {
  return /\.md$/i.test(name) ? name : name + '.md';
}

function rename(oldName, newName) {
  const from = resolvePath(oldName);
  if (!fs.existsSync(from)) {
    throw new Error('笔记不存在');
  }
  validateName(newName);
  const to = resolvePath(ensureMd(newName.trim()));
  if (to === from) {
    throw new Error('新名称与原名相同');
  }
  if (fs.existsSync(to)) {
    throw new Error('目标笔记已存在');
  }
  fs.renameSync(from, to);
  return { name: path.basename(to) };
}

function copy(name) {
  const from = resolvePath(name);
  if (!fs.existsSync(from)) {
    throw new Error('笔记不存在');
  }
  const base = path.basename(from).replace(/\.md$/i, '');
  let target = `${base} 副本.md`;
  let index = 2;
  while (fs.existsSync(resolvePath(target))) {
    if (index > 999) {
      throw new Error('副本数量已达上限');
    }
    target = `${base} 副本 ${index}.md`;
    index++;
  }
  const to = resolvePath(target);
  fs.copyFileSync(from, to);
  return { name: path.basename(to) };
}

function del(name) {
  const filePath = resolvePath(name);
  if (!fs.existsSync(filePath)) {
    throw new Error('笔记不存在');
  }
  fs.unlinkSync(filePath);
}

module.exports = { list, get, create, update, del, rename, copy };
