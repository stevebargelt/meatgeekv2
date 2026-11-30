# The server updates Lock-screen Activities through one APNs broadcast channel per Cook

The API keeps each Active Cook's **Lock-screen Activity** current with the app closed. When a Cook starts it creates one iOS broadcast channel for it and stores the id on the Cook (`liveActivityChannelId`). Every phone's activity for that Cook subscribes to the channel, and the server sends each update once, to the channel, whichever phones are listening. When the Cook stops, the server sends the end and deletes the channel.

The owner's trials on real phones showed that per-activity update tokens do not work for this: a new activity's token was not shown to reach the server while the app was swiped away, and APNs answered 200 for the token of an activity that had ended. Per-activity tokens would leave a restarted activity impossible to update, and the server would have to work out on its own which tokens were dead.

## Consequences

- Updates go about once a minute per Active Cook at low priority (5), which does not count against iOS's update budget, never once per Reading. A Milestone reached goes at once at high priority (10) with no alert of its own; the normal Notification is the alert.
- Each update sets a `stale-date`, so the activity shows its age by itself when updates stop.
- Starting an activity remotely uses a separate push-to-start token per phone, and every push-to-start carries an alert body.
- Broadcast channels need iOS 18.

History: #249, #250.
