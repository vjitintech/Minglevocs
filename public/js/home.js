import { $, registerSW } from './util.js';

registerSW();
const pin = $('#home-pin');
pin.addEventListener('input', () => {
  pin.value = pin.value.replace(/\D/g, '').slice(0, 6);
});
$('#home-join').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = pin.value.replace(/\D/g, '');
  if (v.length !== 6) {
    pin.focus();
    return;
  }
  location.href = `join.html#p=${v}`;
});
