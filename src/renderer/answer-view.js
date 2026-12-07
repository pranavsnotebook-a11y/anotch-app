(() => {
  function appendFormatted(node, text) {
    for (const part of answerBlocks(text)) {
      if (part.type === 'text') { appendDelivery(node, part.text); continue; }
      const body = document.createElement(part.type === 'strong' ? 'strong' : 'code');
      body.textContent = part.text;
      const parent = part.type === 'code' ? node.appendChild(document.createElement('pre')) : node;
      parent.append(body);
    }
  }

  function appendDelivery(node, text) {
    const re = /([ \t]+\/\/[ \t]*)|([ \t]+\/[ \t]+)|(?<=^|[^*\w])\*([^*\n]{1,40})\*(?![*\w])/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) node.append(text.slice(last, m.index));
      if (m[1]) node.append(document.createElement('br'));
      else if (m[2]) node.append(' ', Object.assign(document.createElement('span'), { className: 'beat', textContent: '·' }), ' ');
      else node.append(Object.assign(document.createElement('em'), { className: 'stress', textContent: m[3] }));
      last = re.lastIndex;
    }
    if (last < text.length) node.append(text.slice(last));
  }

  function renderAnswer(node, text) {
    const choice = isChoiceAnswer(text);
    node.classList.toggle('choice-answer', choice);
    if (choice) { node.textContent = text.trim(); return; }
    const { lead, detail } = answerPresentation(text);
    node.replaceChildren();
    for (const [name, section] of [['answer-lead', lead], ['answer-detail', detail]]) {
      if (!section) continue;
      const part = document.createElement('div');
      part.className = name;
      appendFormatted(part, section);
      node.append(part);
    }
  }

  function chatEntry(role, text) {
    const node = document.createElement('div');
    node.className = 'chat-entry ' + role;
    if (role === 'assistant') renderAnswer(node, text);
    else node.textContent = text;
    return node;
  }

  function paintMessages(answer, asked, turns, active, emptyAnswer) {
    const latestQuestion = active ? -1 : turns.findLastIndex(turn => turn.role === 'user');
    const content = turns.flatMap((turn, index) => index === latestQuestion ? [] : [chatEntry(turn.role, turn.content)]);
    if (active) {
      active.node = chatEntry('assistant', active.answer);
      content.push(active.node);
    }
    const question = active?.title || turns[latestQuestion]?.content || '';
    asked.hidden = !question;
    asked.textContent = question ? 'Asked: ' + question.trim().split(/\r?\n/, 1)[0] : '';
    asked.title = question;
    answer.replaceChildren(...(content.length ? content : [emptyAnswer.cloneNode(true)]));
  }

  window.anotchAnswer = { paintMessages, renderAnswer };
})();
