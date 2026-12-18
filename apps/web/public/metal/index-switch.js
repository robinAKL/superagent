const frame = document.getElementById('frame');
const label = document.getElementById('frameLabel');
const full = document.getElementById('frameFull');

function show(src) {
  frame.src = src;
  label.textContent = '内嵌：' + src.replace('./', '');
  full.href = src;
}

document.querySelectorAll('[data-embed]').forEach((btn) => {
  btn.addEventListener('click', () => show('./' + btn.dataset.embed));
});

show('./c.html');
