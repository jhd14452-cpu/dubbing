// root.js

// Avoid duplicate injection
if (!document.getElementById('tellus-root-container-idHeRsIlfS')) {
    const host = document.createElement('div');
    host.id = 'tellus-root-container-idHeRsIlfS';

    host.style.position = 'fixed';
    host.style.top = '0';
    host.style.left = '0';
    host.style.width = '100%';
    host.style.height = '0px';
    host.style.margin = '0';
    host.style.padding = '0';
    host.style.boxSizing = 'border-box';
    host.style.zIndex = '2147483647'; // '2147483647' is the highest signed 32-bit number (2^31 - 1) (i.e. absolute highest number z-index can take)

    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });

    // Add style
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = chrome.runtime.getURL('style.css');
    shadow.appendChild(style);

    // Load and inject content.html
    fetch(chrome.runtime.getURL('content.html'))
        .then(res => res.text())
        .then(html => {
            const wrapper = document.createElement('div');
            wrapper.id = 'tellus-body';
            wrapper.setAttribute('theme', 'light');
            wrapper.setAttribute('state', 'closed');
            wrapper.setAttribute('playing-state', 'open');
            wrapper.innerHTML = html;
            shadow.appendChild(wrapper);
        });
}