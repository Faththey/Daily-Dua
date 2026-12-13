/* Daily Dua: lets reminder notifications show on phones and opens the app when tapped */
self.addEventListener('install',function(){self.skipWaiting();});
self.addEventListener('activate',function(e){e.waitUntil(self.clients.claim());});
self.addEventListener('notificationclick',function(e){
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(function(list){
    if(list.length)return list[0].focus();
    return self.clients.openWindow('./');
  }));
});
