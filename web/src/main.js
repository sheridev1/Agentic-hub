import '@quasar/extras/material-icons/material-icons.css'
import { Dialog, Notify, Quasar } from 'quasar'
import 'quasar/dist/quasar.css'
import { createApp } from 'vue'
import App from './App.vue'
import './app.css'

const brand = { primary: '#4f46e5', secondary: '#0ea5e9', accent: '#8b5cf6', positive: '#16a34a', negative: '#dc2626', warning: '#f59e0b', info: '#0284c7', dark: '#171a21', 'dark-page': '#0f1115' }
createApp(App).use(Quasar, { plugins: { Notify, Dialog }, config: { dark: 'auto', brand, notify: { position: 'top', timeout: 3500 } } }).mount('#app')

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js')
