// What clicks do in a mockup, by attribute. The page has no network and
// nothing here is needed to draw it.
//   data-pick            in a row of tabs, list rows or bar buttons: lights the clicked one
//   data-show="id"       shows #id, and hides what its neighbours show
//   data-menu="id"       opens and closes the menu #id
//   class="tb-switch"    turns on and off
document.addEventListener('click', (event) => {
  const hit = (selector) => event.target.closest(selector);
  const opener = hit('[data-menu]');
  const wanted = opener && document.getElementById(opener.dataset.menu);
  for (const menu of document.querySelectorAll('.tb-menu')) {
    if (menu === wanted) menu.hidden = !menu.hidden;
    else if (menu.id && document.querySelector(`[data-menu="${CSS.escape(menu.id)}"]`)) menu.hidden = true;
  }
  hit('.tb-switch')?.classList.toggle('on');
  const picked = hit('[data-pick], [data-show], .tb-tabs > *');
  if (!picked) return;
  for (const other of picked.parentElement.children) {
    if (other !== picked && !other.matches('[data-pick], [data-show], .tb-tabs > *')) continue;
    other.classList.toggle('on', other === picked);
    if (other.dataset.show && other !== picked) hide(other.dataset.show);
  }
  if (picked.dataset.show) document.getElementById(picked.dataset.show)?.removeAttribute('hidden');
  function hide(id) {
    if (id !== picked.dataset.show) document.getElementById(id)?.setAttribute('hidden', '');
  }
});
