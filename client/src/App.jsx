import React, { useEffect, useState } from 'react';
import ListenerView from './components/ListenerView.jsx';
import AdminView from './components/AdminView.jsx';

function getRouteFromPath() {
  return window.location.pathname.startsWith('/admin') ? 'admin' : 'radio';
}

export default function App() {
  const [route, setRoute] = useState(getRouteFromPath);

  useEffect(() => {
    const onPopState = () => setRoute(getRouteFromPath());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigateTo = (target) => {
    const nextPath = target === 'admin' ? '/admin' : '/';
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setRoute(target);
  };

  if (route === 'admin') {
    return <AdminView onBackToRadio={() => navigateTo('radio')} />;
  }

  return <ListenerView onOpenAdmin={() => navigateTo('admin')} />;
}
