// condense-scheduler.js — 2026-12-23 从 qq-bot/bridge/index.js 摘出的 condense 调度部分
//
// 运行位置：C:\Users\Lenovo\Documents\DSH\qq-bot\bridge\index.js
// 依赖（都在 index.js 里）：memoryV2（引擎 = ./memory-v2.js）、chatStore、brainAnswer、
//   cfg、log、lastActivityTs、overlapBigrams、memoryV2.prune / add / reinforce
//
// 本文件是「参考摘录」，不是独立可运行模块；生产运行的是 index.js 里的同名函数。
//
// 2026-12-23 的改动：
//  1. condenseConversation 用数据游标 stats.condensedThrough（已提炼到哪条消息的 ts），
//     不再拿 lastCondenseAt 当数据游标（它结束时设成 now）。
//     取数据从 slice(-80)（尾巴）改成 slice(0,80)（从头取最老的未提炼一批）。
//  2. scheduleCondenser 的 tick：有积压（>80 条未提炼）就不等静默，直接处理下一批。
//  3. askAnthropic 的上下文压缩分支开头：await condenseConversation(chatKey)，先提炼再压缩。
//  4. （引擎本身）桶扩容 150/240/180、coreCap 40、coldCap 900 → 见 ./memory-v2.js
//
// ==== 摘录开始（原样，含注释） ====

async function condenseConversation(chatKey) {
  const st = memoryV2.state()[chatKey];
  const lastAt = (st && st.stats && st.stats.lastCondenseAt) || 0;
  // 2026-12-23：数据游标 condensedThrough（已提炼到哪条消息的 ts）。
  // 原来 lastCondenseAt 同时当调度时钟和数据游标，结束时设成 now；
  // 而数据只取 slice(-80) → 积压超过 80 条时中间那段被永久跳过。
  const through = (st && st.stats && st.stats.condensedThrough != null) ? st.stats.condensedThrough : lastAt;
  const sess = chatStore.getSession(chatKey);
  const msgs = ((sess && sess.messages) || []).filter((m) => (m.ts || 0) > through && !m.synthetic);
  if (msgs.length < 2) return;
  const chunkSize = memoryV2.CONFIG.condense.chunkSize;
  const recent = msgs.slice(0, 80);   // 从头取最老的未提炼消息（原来 slice(-80) 取尾巴）
  const batchMax = recent.reduce((mx, m) => Math.max(mx, m.ts || 0), 0);
  let totalEntries = 0;
  for (let i = 0; i < recent.length; i += chunkSize) {
    const chunk = recent.slice(i, i + chunkSize);
    // 浮动提取上限：每块独立，按字数（每 250 字一条）与轮数（每 5 轮一条）取大，3~40 条
    const chunkChars = chunk.reduce((s, m) => s + String(m.content || '').length, 0);
    const capCfg = memoryV2.CONFIG.condense;
    const cap = Math.min(capCfg.maxCap, Math.max(capCfg.minCap || 3, Math.max(Math.ceil(chunkChars / 250), Math.ceil(chunk.length / 5))));
    const text = chunk.map((m) => (m.role === 'user' ? '对方：' : '你：') + String(m.content).slice(0, 200)).join('\n');
    // 已有记忆参考（冲突检测用）：最近 30 条桶内记忆的 id + 摘要
    let existing = '';
    try {
      const st = memoryV2.state()[chatKey];
      const all = [...st.core, ...st.entity, ...st.event, ...st.concept].slice(-30);
      existing = all.map((m) => m.id + ':' + String(m.text).slice(0, 40)).join('；');
    } catch {}
    const conflictHint = existing
      ? '已有记忆参考（id:内容）：' + existing + '。如果新事实与某条已有记忆矛盾（例如对方改变了喜好/约定），把那条的 id 放进新条目的 conflicts 数组。'
      : '';
    const prompt = '把以下对话提炼成长期记忆条目（JSON数组）。每条：{"text":"一句话事实","bucket":"entity|event|concept","importance":1-10,"entities":["涉及的人/物"],"links":[],"conflicts":[],"dups":[],"event_date":"YYYY-MM-DD"}。dups=与这条新记忆重复/同义的已有记忆id（没有就空数组；重复的不要新增，把已有id放进dups）。event_date=这条事实发生/成立的真实日期（从对话里的日期线索推断，如"上周三""5月20日"，没有线索就用今天）。⭐ 数字/金额/时长/距离/计算结果（平均、总和、累计几天）必须写进 text，不要省略。' + conflictHint + 'entity=关于人/物的稳定事实；event=发生过的事；concept=想法/约定/规则。⭐ 称呼/叫法（谁叫谁什么、正式或私下的叫法变化）也算值得记住的事实，不要当寒暄丢掉。⭐ 不要记瞬时时间点（「现在几点」「今天几号」「13:52」这类），只记带日期的约定/安排（如「明天10点起床」）；时间点会过期，记了反而误导。⭐ 频率副词必须原样保留（通常/一般/总是/每次/有时/从不/不再；英文 usually/always/every/never）——"我通常六点去健身房"要写成完整原意，不能写成"六点去健身房"；丢了频率词，这条就会被当成一次性事件。同一习惯出现两个不同值时（2月说"通常7点"、5月说"通常6点"）各记一条、各自带日期和频率词，不许合并成一句。⭐ 计划和已完成必须分开写：说「我想试/打算/准备/下次/要不然」是计划，text 写成「计划…」；只有真的做了才写已完成。绝不许把计划写成做了，也不许把旧事的结果安到新计划上（例："这周末想试新配方"不能被写成"试了、做失败了"）。⭐ 同一件事/同一件东西在多个会话出现时，entities 用同一个名字（同一项目、同一物品、同一本书用同一个称呼），这样以后能被认成同一件事；不同的事不要共用一个名字。⭐ 用户表达讨厌/禁止/不想提/别说的事项 → bucket="taboo"，importance≥8（这类必须记住，为了以后回避）。只保留值得长期记住的，丢掉寒暄和琐事，最多' + cap + '条。只输出JSON数组，不要其他文字。\n\n' + text;
    try {
      const raw = await brainAnswer(prompt, { sender: '系统' }, { memoryText: '', historyText: '', chatKey, ephemeral: true });
      const m = raw.match(/\[[\s\S]*\]/);
      const entries = JSON.parse(m ? m[0] : '[]');
      if (Array.isArray(entries) && entries.length) {
        // 矛盾失效：新记忆标注的 conflicts → 旧记忆标为被取代
        for (const e of entries) {
          if (Array.isArray(e.conflicts) && e.conflicts.length) {
            memoryV2.markSuperseded(chatKey, e.conflicts, e.text);
            log('记忆冲突:', e.conflicts.length, '条旧记忆被新记忆取代');
          }
        }
        // 提炼去重：LLM 标出与已有记忆重复的条目 → 不新增（强化已有）
        const dupEntries = entries.filter((e) => Array.isArray(e.dups) && e.dups.length);
        if (dupEntries.length) {
          for (const e of dupEntries) memoryV2.reinforce(chatKey, [e]);
          log('提炼去重:', dupEntries.length, '条与已有记忆重复，跳过新增');
        }
        const cleanEntries = entries.filter((e) => !(Array.isArray(e.dups) && e.dups.length));
        entries.length = 0;
        entries.push(...cleanEntries);
        // 两阶段：event 骨架 → 按对话原文细化为情景记忆（每 5 个一批）
        const evs = entries.filter((e) => e.bucket === 'event');
        if (evs.length) {
          for (let gi = 0; gi < evs.length; gi += 5) {
            const group = evs.slice(gi, gi + 5);
            const blocks = group.map((e, idx) => {
              let best = '', bestOv = 0;
              for (const msg2 of chunk) {
                const ov = overlapBigrams(String(msg2.content || ''), String(e.text || ''));
                if (ov > bestOv) { bestOv = ov; best = String(msg2.content || ''); }
              }
              const src = bestOv >= 2 ? best.slice(0, 600) : String((chunk[0] && chunk[0].content) || '').slice(0, 600);
              return '### 事件' + (idx + 1) + '：' + (e.text || '') + '\n【对话原文】' + src;
            }).join('\n\n');
            const p2 = '下面是若干事件骨架和对应的对话原文。请为每个事件写一段详细情景描述（80~200字）：保留对话原话、情绪、场景，不要压成总结。输出JSON数组：[{"index":1,"text":"..."}]。只输出JSON数组，不要其他文字。\n\n' + blocks;
            try {
              const raw2 = await brainAnswer(p2, { sender: '系统' }, { memoryText: '', historyText: '', chatKey, ephemeral: true });
              const m2 = raw2.match(/\[[\s\S]*\]/);
              const arr2 = JSON.parse(m2 ? m2[0] : '[]');
              for (const item of Array.isArray(arr2) ? arr2 : []) {
                const idx = Number(item.index) - 1;
                if (idx >= 0 && idx < group.length && item.text) group[idx].text = String(item.text).slice(0, 200);
              }
            } catch (e2) { log('记忆细化失败:', e2.message); }
          }
        }
        memoryV2.add(chatKey, entries, { source: 'condense' });
        memoryV2.reinforce(chatKey, entries);
        totalEntries += entries.length;
      }
    } catch (e) { log('记忆提炼失败:', e.message); }
  }
  if (totalEntries > 0) {
    const r = memoryV2.prune(chatKey);
    // 向量补全（语义检索；Ollama 不可用则静默跳过，下次补）
    if (memoryV2.ensureVectors) memoryV2.ensureVectors(chatKey).then((v) => { if (v && v.added) log('向量: 新增', v.added, '条'); }).catch(() => {});
    log(`记忆提炼: ${totalEntries} 条（${recent.length} 条消息/${Math.ceil(recent.length / chunkSize)} 块）→ 删 ${r.deleted} 压 ${r.compressed} 溢出 ${r.overflow || 0} core ${r.core}`);
  }
  const s2 = memoryV2.state()[chatKey];
  if (s2) {
    s2.stats.lastCondenseAt = Date.now();
    // 游标只推到「这批处理到的那条」，不是 now → 剩下的下个 tick 接着提
    if (batchMax) s2.stats.condensedThrough = Math.max(s2.stats.condensedThrough || 0, batchMax);
    memoryV2.save();
  }
}

function scheduleCondenser() {
  const tick = async () => {
    try {
      const chatKey = 'u' + ((cfg.proactive && cfg.proactive.targets && cfg.proactive.targets[0] && cfg.proactive.targets[0].id) || '');
      const st = memoryV2.state()[chatKey];
      if (st) {
        const sess = chatStore.getSession(chatKey);
        const through = (st.stats.condensedThrough != null) ? st.stats.condensedThrough : (st.stats.lastCondenseAt || 0);
        const newCount = ((sess && sess.messages) || []).filter((m) => (m.ts || 0) > through && !m.synthetic).length;
        const sinceCondense = Date.now() - (st.stats.lastCondenseAt || 0);
        const quiet = Date.now() - lastActivityTs;
        const minQuiet = memoryV2.CONFIG.condense.minQuietMs;
        const maxDelay = memoryV2.CONFIG.condense.maxDelayMs;
        // 2026-12-23：有积压（超过一批 80 条）就不等静默，接着处理下一批，防止被上下文压缩吃掉
        const backlog = newCount > 80;
        if (newCount > 0 && (backlog || quiet >= minQuiet || sinceCondense >= maxDelay)) await condenseConversation(chatKey);
      }
    } catch (e) { log('记忆提炼调度异常:', e.message); }
    setTimeout(tick, 5 * 60 * 1000);
  };
  log('记忆提炼: 已启用（安静 30 分钟 或 距上次打包 2 小时 强制 → 打包提炼 → 分桶打分关联 → 软淘汰）');
  setTimeout(tick, 5 * 60 * 1000);
}

// ==== 摘录结束 ====

// --- 压缩前先提炼（在 index.js 的 askAnthropic 里，上下文压缩分支开头）---
//   if (sess.messages.length > maxMsgs && !ctx.ephemeral) {
//     // 2026-12-23：压缩前先把还没提炼的跑完——摘要会吃掉原文，condense 就再也看不到
//     try { await condenseConversation(chatKey); } catch (e) { }
//     const old = sess.messages.slice(0, sess.messages.length - keepMsgs);
//     ...
//   }
