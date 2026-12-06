// The quickstart as a page of its own: draw the app into <main>, then say the page is drawn.
import app from './quickstart.mjs';

app(document.querySelector('main'));
document.body.dataset.ready = 'yes';
