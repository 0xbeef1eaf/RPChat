package app.rpchat.companion

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.widget.Toast

/** A Quick Settings tile: one tap sends Stop, even from the lock screen. */
class StopTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = Tile.STATE_ACTIVE
            label = getString(R.string.stop)
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        StopQueue.push(this, "tile")
        Toast.makeText(this, "Stop sent", Toast.LENGTH_SHORT).show()
    }
}
