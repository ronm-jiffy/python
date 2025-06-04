// popup.js
// This script runs when the extension popup is opened.

document.getElementById('helloButton').addEventListener('click', () => {
  // When the button is clicked, this alert will show.
  // In a real extension, you'd do something more useful here!
  alert('Greetings, Sir!');
});