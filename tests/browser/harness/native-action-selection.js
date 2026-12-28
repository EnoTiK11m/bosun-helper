'use strict';
const assert = require('node:assert/strict');

async function selectNativeAction(client, type = 'note', key = 'synthetic.alert{site=example}', id = 123) {
  const result = await client.send('Runtime.evaluate', { expression: `(() => {
    const type = ${JSON.stringify(type)}, key = ${JSON.stringify(key)}, id = ${JSON.stringify(id)};
    const previousUrl = location.href;
    history.replaceState(null, '', '/synthetic-action-source');
    const directive = document.createElement('ts-' + type);
    const link = document.createElement('a');
    link.href = '/action?type=' + type + '&key=' + encodeURIComponent(key);
    link.setAttribute('ng-href', "{{action('" + type + "')}}");
    link.textContent = 'Select incident';
    link.style.cssText = 'position:fixed;left:200px;top:10px;width:180px;height:40px;z-index:2147483647';
    const original = window.angular;
    const scope = { state: { Id: id, AlertKey: key }, $root: { $on() {} } };
    window.angular = { ...original, element: node => node === link ? { scope: () => scope } : original?.element(node) };
    link.onclick = event => {
      event.preventDefault();
      history.replaceState(null, '', new URL(previousUrl).pathname === '/action' ? previousUrl : link.href);
      window.angular = original;
      directive.remove();
    };
    directive.appendChild(link);
    document.body.appendChild(directive);
    return true;
  })()`, returnByValue: true });
  assert.equal(result.result?.value, true);
  for (const event of ['mousePressed', 'mouseReleased']) {
    await client.send('Input.dispatchMouseEvent', { type: event, x: 225, y: 25, button: 'left', clickCount: 1 });
  }
}

module.exports = selectNativeAction;
